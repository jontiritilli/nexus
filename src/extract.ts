import { readFile, appendFile, writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { homedir } from 'os';
import {
  saveMemory,
  getVaultPath,
  listMemories,
  type MemoryType,
  type Tier,
} from './vault.js';
import { saveEpisode } from './episodes.js';
import { embed, memoryEmbedText, searchSimilar } from './embeddings.js';
import { callClaude, lastLLMFailure, describeLLMFailure } from './llm.js';

const LOG_PATH = join(homedir(), '.nexus', 'extract.log');
const METRICS_PATH = join(homedir(), '.nexus', 'extract-metrics.jsonl');
const STATE_PATH = join(homedir(), '.nexus', 'extract-state.json');
export const SIMILARITY_THRESHOLD = 0.9;
const EXTRACT_METRICS_CAP = 1000;

const DEFAULT_EXTRACT_MODEL = 'claude-haiku-4-5';

function resolveExtractModel(): string {
  return (
    process.env.NEXUS_EXTRACT_MODEL ||
    DEFAULT_EXTRACT_MODEL
  );
}

// The Stop event payload Claude Code writes to stdin
interface StopEvent {
  transcript_path?: string;
  session_id?: string;
  cwd?: string;
}

interface ExtractedMemory {
  content: string;
  type: MemoryType;
  title: string;
  confidence: number;
  tags: string[];
}

interface ExtractedEpisode {
  title: string;
  summary: string;
  tags: string[];
}

interface ExtractionResult {
  memories: ExtractedMemory[];
  episode: ExtractedEpisode | null;
}

interface TranscriptMessage {
  type: 'user' | 'assistant';
  message: {
    role?: string;
    content: string | Array<{ type: string; text?: string }>;
  };
  uuid?: string;
}

interface ExtractState {
  lastUuid?: string;
}

async function log(msg: string): Promise<void> {
  try {
    await mkdir(join(homedir(), '.nexus'), { recursive: true });
    const ts = new Date().toISOString();
    await appendFile(LOG_PATH, `[${ts}] ${msg}\n`, 'utf-8');
  } catch {
    // non-fatal
  }
}

async function loadState(): Promise<ExtractState> {
  try {
    const raw = await readFile(STATE_PATH, 'utf-8');
    return JSON.parse(raw) as ExtractState;
  } catch {
    return {};
  }
}

async function saveState(state: ExtractState): Promise<void> {
  try {
    await mkdir(join(homedir(), '.nexus'), { recursive: true });
    await writeFile(STATE_PATH, JSON.stringify(state, null, 2), 'utf-8');
  } catch {
    // non-fatal
  }
}

async function logUsage(record: {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  ts: string;
}): Promise<void> {
  try {
    await mkdir(join(homedir(), '.nexus'), { recursive: true });
    let lines: string[] = [];
    try {
      const raw = await readFile(METRICS_PATH, 'utf-8');
      lines = raw.trim().split('\n').filter(Boolean);
    } catch {
      // file doesn't exist yet
    }
    lines.push(JSON.stringify(record));
    if (lines.length > EXTRACT_METRICS_CAP) lines = lines.slice(lines.length - EXTRACT_METRICS_CAP);
    await writeFile(METRICS_PATH, lines.join('\n') + '\n', 'utf-8');
  } catch {
    // non-fatal
  }
}

function readTranscriptTurns(
  lines: string[],
  sinceUuid?: string,
): { turns: Array<{ role: 'user' | 'assistant'; text: string }>; lastUuid: string | undefined } {
  const records = lines
    .map((l) => { try { return JSON.parse(l) as TranscriptMessage; } catch { return null; } })
    .filter((r): r is TranscriptMessage => r !== null && (r.type === 'user' || r.type === 'assistant'));

  let startIdx = 0;
  if (sinceUuid) {
    const idx = records.findIndex((r) => r.uuid === sinceUuid);
    if (idx !== -1) startIdx = idx + 1;
  }

  const fresh = records.slice(startIdx);
  if (fresh.length === 0) return { turns: [], lastUuid: sinceUuid };

  const turns = fresh.map((r) => {
    let text = '';
    if (typeof r.message?.content === 'string') {
      text = r.message.content;
    } else if (Array.isArray(r.message?.content)) {
      text = r.message.content
        .filter((b) => b.type === 'text' && b.text)
        .map((b) => b.text!)
        .join('\n');
    }
    return { role: r.type as 'user' | 'assistant', text: text.slice(0, 2000) };
  }).filter((t) => t.text.length > 0);

  const lastUuid = fresh[fresh.length - 1]?.uuid;
  return { turns, lastUuid };
}

function deriveProjectFromCwd(cwd: string): { project: string; tier: Tier } {
  const devDir = join(homedir(), 'dev');
  if (cwd.startsWith(devDir)) {
    const rel = cwd.slice(devDir.length + 1).split('/')[0];
    if (rel) return { project: rel, tier: 'project' };
  }
  return { project: '', tier: 'global' };
}

// Static block — eligible for prompt caching once it grows past the minimum prefix.
// Note: at ~500 tokens this is below Haiku's 2048-token cache threshold; the split
// is structurally correct and caching will engage automatically as the prompt grows.
export const EXTRACTION_SYSTEM_PROMPT = `You are analyzing a Claude Code session transcript to extract durable memories and an episode summary.

MEMORY TYPES:
- preference: how the user likes things done; explicit corrections ("don't do X", "always do Y")
- pattern: recurring decisions, validated approaches, architectural choices
- context: role background, project goals, references, infrastructure facts
- style: communication or coding style notes
- decision: one-time architectural choices with rationale (permanent)

CONFIDENCE SCALE:
- 1.0: explicit correction or directly stated preference
- 0.8: pattern clearly observed or confirmed approach
- 0.6: inferred from behavior, observed once
- 0.5: tentative, uncertain whether worth keeping

RULES:
- Only extract information not already covered by existing memories
- Prefer updating over creating new when content overlaps
- Skip ephemeral task details, in-progress work, and debugging steps
- An episode should only be saved if meaningful work landed (code committed, design finalized, non-obvious insight established)
- If nothing worth saving was discussed, return empty arrays and null episode

Respond ONLY with valid JSON matching this schema exactly:
{
  "memories": [
    {
      "content": "plain text memory body with Why: and How to apply: lines for preference/pattern types",
      "type": "preference|pattern|context|style|decision",
      "title": "short kebab-friendly display name",
      "confidence": 0.5,
      "tags": ["tag1", "tag2"]
    }
  ],
  "episode": {
    "title": "Short episode title",
    "summary": "Narrative summary of what happened and outcomes",
    "tags": ["tag1", "tag2"]
  }
}

If no episode should be saved, set "episode" to null.`;

export function buildExtractionUserMessage(
  turns: Array<{ role: 'user' | 'assistant'; text: string }>,
  existingMemories: Array<{ id: string; title?: string; content: string }>,
): string {
  const existing = existingMemories
    .slice(0, 60)
    .map((m) => `- ${m.id}: ${(m.title || m.content.split('\n')[0]).slice(0, 80)}`)
    .join('\n');

  const convo = turns
    .map((t) => `${t.role.toUpperCase()}: ${t.text}`)
    .join('\n\n');

  return `EXISTING MEMORIES (do not duplicate these):
${existing || '(none yet)'}

CONVERSATION:
${convo}`;
}

export function parseResult(raw: string): ExtractionResult | null {
  try {
    const cleaned = raw.replace(/^```[a-z]*\n?/m, '').replace(/```$/m, '').trim();
    const parsed = JSON.parse(cleaned) as ExtractionResult;
    // Validate shape
    if (!Array.isArray(parsed.memories)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function isSimilarToExisting(
  vaultPath: string,
  candidate: Pick<ExtractedMemory, 'content' | 'tags'>,
  threshold: number,
  deps: {
    embed: typeof embed;
    searchSimilar: typeof searchSimilar;
    log: typeof log;
  } = { embed, searchSimilar, log },
): Promise<{ id: string; score: number } | null> {
  try {
    const vec = await deps.embed(memoryEmbedText(candidate));
    const hits = await deps.searchSimilar(vaultPath, vec, { limit: 1 });
    if (hits.length > 0 && hits[0].score >= threshold) {
      return { id: hits[0].id, score: hits[0].score };
    }
  } catch (error) {
    await deps.log(`Dedup check failed, saving anyway: ${error}`);
  }
  return null;
}

export async function findBatchDuplicates(
  vaultPath: string,
  memories: Array<Pick<ExtractedMemory, 'content' | 'tags'>>,
  threshold: number,
  check = isSimilarToExisting,
): Promise<Array<{ id: string; score: number } | null>> {
  return Promise.all(memories.map((memory) => check(vaultPath, memory, threshold)));
}

export async function extract(opts: {
  transcriptPath: string;
  sessionId?: string;
  cwd?: string;
}): Promise<void> {
  const { project, tier } = deriveProjectFromCwd(opts.cwd || process.cwd());
  const vaultPath = await getVaultPath();

  const state = await loadState();

  let lines: string[];
  try {
    const raw = await readFile(opts.transcriptPath, 'utf-8');
    lines = raw.split('\n').filter((l) => l.trim());
  } catch (e) {
    await log(`Failed to read transcript: ${e}`);
    return;
  }

  const { turns, lastUuid } = readTranscriptTurns(lines, state.lastUuid);
  if (turns.length === 0) {
    await log('No new transcript content since last extract — skipping');
    return;
  }

  const existing = await listMemories();
  const existingSummary = existing.map((m) => ({
    id: m.id,
    title: m.title,
    content: m.content,
  }));

  const model = resolveExtractModel();
  const userMessage = buildExtractionUserMessage(turns, existingSummary);
  await log(`Extracting from ${turns.length} new turns (session: ${opts.sessionId ?? 'unknown'}, model: ${model})`);

  const response = await callClaude({
    model,
    system: EXTRACTION_SYSTEM_PROMPT,
    prompt: userMessage,
    maxTokens: 4096,
  });

  if (!response) {
    // Runs from a backgrounded Stop hook — never prompt, just log the reason.
    // describeLLMFailure distinguishes bad credentials from a 429, a 500, or an
    // offline machine; blaming credentials for all of them sends users to
    // re-authenticate when nothing is wrong with their token.
    await log(`Extraction skipped — ${describeLLMFailure(lastLLMFailure())}`);
    return;
  }

  // Log usage
  const usageRecord = {
    model,
    inputTokens: response.usage.inputTokens,
    outputTokens: response.usage.outputTokens,
    cacheReadTokens: response.usage.cacheReadTokens,
    ts: new Date().toISOString(),
  };
  await log(`Usage: input=${usageRecord.inputTokens} output=${usageRecord.outputTokens} cacheRead=${usageRecord.cacheReadTokens}`);
  await logUsage(usageRecord);

  const result = parseResult(response.text);
  if (!result) {
    await log(`Failed to parse Claude response: ${response.text.slice(0, 200)}`);
    return;
  }

  let saved = 0;
  let skipped = 0;
  const savedMemoryIds: string[] = [];

  const memories = (result.memories ?? []).filter((memory) => {
    if (memory.content && memory.type && memory.title) return true;
    skipped++;
    return false;
  });
  // Checks can run concurrently. Intra-batch duplicates were not caught by the
  // sequential version either because embedding upserts are fire-and-forget.
  const dedupResults = await findBatchDuplicates(vaultPath, memories, SIMILARITY_THRESHOLD);

  for (const [index, m] of memories.entries()) {
    const duplicate = dedupResults[index];
    if (duplicate) {
      await log(`Skipped "${m.title}" — similar to existing ${duplicate.id} (${duplicate.score.toFixed(4)})`);
      skipped++;
      continue;
    }

    try {
      const savedMemory = await saveMemory({
        content: m.content,
        type: m.type,
        title: m.title,
        confidence: Math.min(1, Math.max(0.5, m.confidence ?? 0.6)),
        tags: m.tags ?? [],
        tier,
        project,
        source: 'extract',
        session_id: opts.sessionId,
        weight: 0.5,
      });
      savedMemoryIds.push(savedMemory.id);
      await log(`Saved memory: "${m.title}" (${m.type}, confidence=${m.confidence})`);
      saved++;
    } catch (e) {
      await log(`Failed to save memory "${m.title}": ${e}`);
    }
  }

  if (result.episode) {
    try {
      await saveEpisode({
        title: result.episode.title,
        summary: result.episode.summary,
        project: project || undefined,
        tags: result.episode.tags ?? [],
        memoryIds: savedMemoryIds,
      });
      await log(`Saved episode: "${result.episode.title}"`);
    } catch (e) {
      await log(`Failed to save episode: ${e}`);
    }
  }

  await log(`Done: ${saved} saved, ${skipped} skipped`);

  if (lastUuid) await saveState({ lastUuid });
}
