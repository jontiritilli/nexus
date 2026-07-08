import { readFile, appendFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { homedir } from 'os';
import Anthropic from '@anthropic-ai/sdk';
import {
  saveMemory,
  getVaultPath,
  listMemories,
  type MemoryType,
  type Tier,
} from './vault.js';
import { saveEpisode } from './episodes.js';
import { embed, searchSimilar } from './embeddings.js';

const LOG_PATH = join(homedir(), '.nexus', 'extract.log');
const STATE_PATH = join(homedir(), '.nexus', 'extract-state.json');
const SIMILARITY_THRESHOLD = 0.85;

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
    const { writeFile } = await import('fs/promises');
    await writeFile(STATE_PATH, JSON.stringify(state, null, 2), 'utf-8');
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
  // Map known project directories to project names
  const devDir = join(homedir(), 'dev');
  if (cwd.startsWith(devDir)) {
    const rel = cwd.slice(devDir.length + 1).split('/')[0];
    if (rel) return { project: rel, tier: 'project' };
  }
  return { project: '', tier: 'global' };
}

function buildExtractionPrompt(
  turns: Array<{ role: 'user' | 'assistant'; text: string }>,
  existingMemories: Array<{ id: string; title?: string; content: string }>,
): string {
  const convo = turns
    .map((t) => `${t.role.toUpperCase()}: ${t.text}`)
    .join('\n\n');

  const existing = existingMemories
    .slice(0, 60)
    .map((m) => `- ${m.id}: ${(m.title || m.content.split('\n')[0]).slice(0, 80)}`)
    .join('\n');

  return `You are analyzing a Claude Code session transcript to extract durable memories and an episode summary.

EXISTING MEMORIES (do not duplicate these):
${existing || '(none yet)'}

CONVERSATION:
${convo}

Your task: identify information from this conversation worth preserving for future sessions.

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
}

async function callClaude(prompt: string): Promise<string | null> {
  try {
    const client = new Anthropic();
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
    });
    const block = response.content[0];
    if (!block || block.type !== 'text') return null;
    return block.text.trim();
  } catch (e) {
    await log(`Claude SDK error: ${e}`);
    return null;
  }
}

function parseResult(raw: string): ExtractionResult | null {
  try {
    const cleaned = raw.replace(/^```[a-z]*\n?/m, '').replace(/```$/m, '').trim();
    return JSON.parse(cleaned) as ExtractionResult;
  } catch {
    return null;
  }
}

async function isSimilarToExisting(
  vaultPath: string,
  content: string,
  threshold: number,
): Promise<string | null> {
  try {
    const vec = await embed(content);
    const hits = await searchSimilar(vaultPath, vec, { limit: 1 });
    if (hits.length > 0 && hits[0].score >= threshold) {
      return hits[0].id;
    }
  } catch {
    // embeddings may not be indexed yet
  }
  return null;
}

export async function extract(opts: {
  transcriptPath: string;
  sessionId?: string;
  cwd?: string;
}): Promise<void> {
  const { project, tier } = deriveProjectFromCwd(opts.cwd || process.cwd());
  const vaultPath = await getVaultPath();

  // Load state to find where we left off
  const state = await loadState();

  // Read transcript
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

  // Load existing memories for context (titles/ids to avoid duplicates)
  const existing = await listMemories();
  const existingSummary = existing.map((m) => ({
    id: m.id,
    title: m.title,
    content: m.content,
  }));

  const prompt = buildExtractionPrompt(turns, existingSummary);
  await log(`Extracting from ${turns.length} new turns (session: ${opts.sessionId ?? 'unknown'})`);

  const raw = await callClaude(prompt);
  if (!raw) {
    await log('Claude call failed');
    return;
  }

  const result = parseResult(raw);
  if (!result) {
    await log(`Failed to parse Claude response: ${raw.slice(0, 200)}`);
    return;
  }

  let saved = 0;
  let skipped = 0;

  for (const m of result.memories ?? []) {
    if (!m.content || !m.type || !m.title) { skipped++; continue; }

    // Dedup check via vector similarity
    const existingId = await isSimilarToExisting(vaultPath, m.content, SIMILARITY_THRESHOLD);
    if (existingId) {
      await log(`Skipped "${m.title}" — similar to existing ${existingId}`);
      skipped++;
      continue;
    }

    try {
      await saveMemory({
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
      });
      await log(`Saved episode: "${result.episode.title}"`);
    } catch (e) {
      await log(`Failed to save episode: ${e}`);
    }
  }

  await log(`Done: ${saved} saved, ${skipped} skipped`);

  // Advance state so next run only processes new turns
  if (lastUuid) await saveState({ lastUuid });
}
