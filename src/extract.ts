import { readFile, appendFile, writeFile, mkdir } from 'fs/promises';
import { dirname } from 'path';
import {
  saveMemory,
  getVaultPath,
  listMemories,
  type MemoryType,
} from './vault.js';
import { saveEpisode } from './episodes.js';
import { embed, memoryEmbedText, searchSimilar } from './embeddings.js';
import { callClaude, lastLLMFailure, describeLLMFailure, parseLLMJson } from './llm.js';
import { deriveProjectFromCwd } from './project.js';
import { resolveAuth, redactTokens } from './auth.js';
import {
  acquireTranscriptLease,
  beginExtractionAttempt,
  claimLegacyCursor,
  extractionGate,
  getExtractionStateHealth,
  getTranscriptExtractState,
  recordExtractionFailure,
  recordExtractionSuccess,
  resolveExtractPaths,
  transcriptKey,
  type ExtractPaths,
  type ExtractionFailureKind,
} from './extract-state.js';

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

async function log(msg: string, logPath = resolveExtractPaths().logPath): Promise<void> {
  try {
    await mkdir(dirname(logPath), { recursive: true });
    const ts = new Date().toISOString();
    await appendFile(logPath, `[${ts}] ${redactTokens(msg)}\n`, 'utf-8');
  } catch {
    // non-fatal
  }
}

export async function logUsage(record: {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  ts: string;
}, metricsPath = resolveExtractPaths().metricsPath): Promise<void> {
  try {
    await mkdir(dirname(metricsPath), { recursive: true });
    let lines: string[] = [];
    try {
      const raw = await readFile(metricsPath, 'utf-8');
      lines = raw.trim().split('\n').filter(Boolean);
    } catch {
      // file doesn't exist yet
    }
    lines.push(JSON.stringify(record));
    if (lines.length > EXTRACT_METRICS_CAP) lines = lines.slice(lines.length - EXTRACT_METRICS_CAP);
    await writeFile(metricsPath, lines.join('\n') + '\n', 'utf-8');
  } catch {
    // non-fatal
  }
}

export function readTranscriptTurns(
  lines: string[],
  sinceUuid?: string,
): {
  turns: Array<{ role: 'user' | 'assistant'; text: string }>;
  lastUuid: string | undefined;
  cursorFound: boolean;
} {
  const records = lines
    .map((l) => { try { return JSON.parse(l) as TranscriptMessage; } catch { return null; } })
    .filter((r): r is TranscriptMessage => r !== null && (r.type === 'user' || r.type === 'assistant'));

  let startIdx = 0;
  let cursorFound = !sinceUuid;
  if (sinceUuid) {
    const idx = records.findIndex((r) => r.uuid === sinceUuid);
    if (idx !== -1) {
      startIdx = idx + 1;
      cursorFound = true;
    }
  }

  const fresh = records.slice(startIdx);
  if (fresh.length === 0) return { turns: [], lastUuid: sinceUuid, cursorFound };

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
  return { turns, lastUuid, cursorFound };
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
  const parsed = parseLLMJson<ExtractionResult>(raw);
  // Validate shape
  if (!parsed || !Array.isArray(parsed.memories)) return null;
  return parsed;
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

export interface ExtractOutcome {
  status: 'success' | 'skipped' | 'failed';
  reason?:
    | 'no-content'
    | 'locked'
    | 'debounce'
    | 'backoff'
    | ExtractionFailureKind;
  saved: number;
  skipped: number;
  transcriptKey: string;
}

export interface ExtractDependencies {
  callClaude: typeof callClaude;
  lastLLMFailure: typeof lastLLMFailure;
  getVaultPath: typeof getVaultPath;
  listMemories: typeof listMemories;
  saveMemory: typeof saveMemory;
  saveEpisode: typeof saveEpisode;
  findBatchDuplicates: typeof findBatchDuplicates;
  now: () => Date;
  random: () => number;
}

const DEFAULT_EXTRACT_DEPENDENCIES: ExtractDependencies = {
  callClaude,
  lastLLMFailure,
  getVaultPath,
  listMemories,
  saveMemory,
  saveEpisode,
  findBatchDuplicates,
  now: () => new Date(),
  random: Math.random,
};

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'I/O error';
}

async function recordFailureSafely(
  key: string,
  sessionId: string | undefined,
  kind: ExtractionFailureKind,
  message: string,
  paths: ExtractPaths,
  deps: ExtractDependencies,
  status?: number,
): Promise<void> {
  try {
    await recordExtractionFailure(
      key,
      sessionId,
      { kind, message: redactTokens(message), status },
      paths,
      deps.now(),
      deps.random,
    );
  } catch (stateError) {
    await log(
      `Could not persist extraction failure (${errorCode(stateError)}).`,
      paths.logPath,
    );
  }
}

export async function extract(opts: {
  transcriptPath: string;
  sessionId?: string;
  cwd?: string;
  paths?: Partial<ExtractPaths>;
  deps?: Partial<ExtractDependencies>;
}): Promise<ExtractOutcome> {
  const paths = resolveExtractPaths(opts.paths);
  const deps = { ...DEFAULT_EXTRACT_DEPENDENCIES, ...opts.deps };
  const key = transcriptKey(opts.transcriptPath);
  const outcome = (
    status: ExtractOutcome['status'],
    reason?: ExtractOutcome['reason'],
    saved = 0,
    skipped = 0,
  ): ExtractOutcome => ({ status, reason, saved, skipped, transcriptKey: key });

  let lease;
  try {
    lease = await acquireTranscriptLease(key, paths, deps.now);
  } catch (error) {
    await log(`Could not acquire extraction lock (${errorCode(error)}).`, paths.logPath);
    return outcome('failed', 'state-io');
  }
  if (!lease) {
    await log(`Extraction already running for transcript ${key}; Stop event skipped.`, paths.logPath);
    return outcome('skipped', 'locked');
  }

  try {
    let snapshot;
    try {
      snapshot = await getTranscriptExtractState(key, paths);
    } catch (error) {
      // Invalid/corrupt state fails closed. Treating it as empty would replay an
      // entire transcript and create duplicate memories.
      await log(`Extraction state unavailable; refusing replay (${errorCode(error)}).`, paths.logPath);
      return outcome('failed', 'state-io');
    }

    const gate = extractionGate(snapshot.state, deps.now());
    if (gate) {
      await log(`Extraction ${gate.reason} active for transcript ${key} until ${gate.retryAt}.`, paths.logPath);
      return outcome('skipped', gate.reason);
    }

    let lines: string[];
    try {
      const raw = await readFile(opts.transcriptPath, 'utf-8');
      lines = raw.split('\n').filter((line) => line.trim());
    } catch (error) {
      const message = `Transcript could not be read (${errorCode(error)}).`;
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'transcript-io', message, paths, deps);
      return outcome('failed', 'transcript-io');
    }

    let cursor = snapshot.state?.last_uuid;
    if (!snapshot.state && snapshot.legacyLastUuid) {
      const legacyProbe = readTranscriptTurns(lines, snapshot.legacyLastUuid);
      cursor = await claimLegacyCursor(
        key,
        opts.sessionId,
        legacyProbe.cursorFound,
        paths,
        deps.now(),
      );
    }

    let transcript = readTranscriptTurns(lines, cursor);
    if (cursor && !transcript.cursorFound) {
      const message = 'Stored extraction cursor is not present in this transcript; refusing a full replay.';
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'state-io', message, paths, deps);
      return outcome('failed', 'state-io');
    }
    if (transcript.turns.length === 0) {
      await log(`No new transcript content for ${key}; extraction skipped.`, paths.logPath);
      return outcome('skipped', 'no-content');
    }
    if (!transcript.lastUuid) {
      const message = 'New transcript content has no stable UUID; refusing writes that could be replayed.';
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'transcript-io', message, paths, deps);
      return outcome('failed', 'transcript-io');
    }

    let attempt;
    try {
      attempt = await beginExtractionAttempt(key, opts.sessionId, paths, deps.now());
    } catch (error) {
      await log(`Could not begin extraction attempt (${errorCode(error)}).`, paths.logPath);
      return outcome('failed', 'state-io');
    }
    if (!attempt.allowed) {
      return outcome('skipped', attempt.reason);
    }
    if (attempt.lastUuid !== cursor) {
      transcript = readTranscriptTurns(lines, attempt.lastUuid);
      if (!transcript.cursorFound || transcript.turns.length === 0 || !transcript.lastUuid) {
        const message = 'Extraction cursor changed unexpectedly while preparing the attempt.';
        await recordFailureSafely(key, opts.sessionId, 'state-io', message, paths, deps);
        return outcome('failed', 'state-io');
      }
    }

    const { project, tier } = deriveProjectFromCwd(opts.cwd || process.cwd());
    let vaultPath: string;
    let existing;
    try {
      vaultPath = await deps.getVaultPath();
      existing = await deps.listMemories();
    } catch (error) {
      const message = `Vault could not be read (${errorCode(error)}).`;
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'vault-io', message, paths, deps);
      return outcome('failed', 'vault-io');
    }
    const existingSummary = existing.map((memory) => ({
      id: memory.id,
      title: memory.title,
      content: memory.content,
    }));

    const model = resolveExtractModel();
    const userMessage = buildExtractionUserMessage(transcript.turns, existingSummary);
    await log(
      `Extracting ${transcript.turns.length} new turns (session: ${opts.sessionId ?? 'unknown'}, transcript: ${key}, model: ${model}).`,
      paths.logPath,
    );

    const response = await deps.callClaude({
      model,
      system: EXTRACTION_SYSTEM_PROMPT,
      prompt: userMessage,
      maxTokens: 4096,
    });

    if (!response) {
      const failure = deps.lastLLMFailure();
      const kind = failure?.kind ?? 'api';
      const message = describeLLMFailure(failure);
      await log(`Extraction failed — ${message}`, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, kind, message, paths, deps, failure?.status);
      return outcome('failed', kind);
    }

    const usageRecord = {
      model,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      cacheReadTokens: response.usage.cacheReadTokens,
      ts: deps.now().toISOString(),
    };
    await log(
      `Usage: input=${usageRecord.inputTokens} output=${usageRecord.outputTokens} cacheRead=${usageRecord.cacheReadTokens}`,
      paths.logPath,
    );
    await logUsage(usageRecord, paths.metricsPath);

    const result = parseResult(response.text);
    if (!result) {
      const message = 'Claude returned malformed extraction JSON.';
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'parse', message, paths, deps);
      return outcome('failed', 'parse');
    }

    let saved = 0;
    let skipped = 0;
    const savedMemoryIds: string[] = [];
    const memories = (result.memories ?? []).filter((memory) => {
      if (memory.content && memory.type && memory.title) return true;
      skipped++;
      return false;
    });

    let dedupResults;
    try {
      dedupResults = await deps.findBatchDuplicates(vaultPath, memories, SIMILARITY_THRESHOLD);
    } catch (error) {
      const message = `Candidate comparison failed (${errorCode(error)}).`;
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'vault-io', message, paths, deps);
      return outcome('failed', 'vault-io', saved, skipped);
    }

    for (const [index, memory] of memories.entries()) {
      const duplicate = dedupResults[index];
      if (duplicate) {
        await log(
          `Skipped "${memory.title}" — similar to existing ${duplicate.id} (${duplicate.score.toFixed(4)}).`,
          paths.logPath,
        );
        skipped++;
        continue;
      }

      try {
        const savedMemory = await deps.saveMemory({
          content: memory.content,
          type: memory.type,
          title: memory.title,
          confidence: Math.min(1, Math.max(0.5, memory.confidence ?? 0.6)),
          tags: memory.tags ?? [],
          tier,
          project,
          source: 'extract',
          session_id: opts.sessionId,
          weight: 0.5,
        });
        savedMemoryIds.push(savedMemory.id);
        await log(`Saved memory: "${memory.title}" (${memory.type}).`, paths.logPath);
        saved++;
      } catch (error) {
        const message = `Memory write failed (${errorCode(error)}); cursor retained for retry.`;
        await log(message, paths.logPath);
        await recordFailureSafely(key, opts.sessionId, 'memory-write', message, paths, deps);
        return outcome('failed', 'memory-write', saved, skipped);
      }
    }

    if (result.episode) {
      try {
        await deps.saveEpisode({
          title: result.episode.title,
          summary: result.episode.summary,
          project: project || undefined,
          tags: result.episode.tags ?? [],
          memoryIds: savedMemoryIds,
        });
        await log(`Saved episode: "${result.episode.title}".`, paths.logPath);
      } catch (error) {
        const message = `Episode write failed (${errorCode(error)}); cursor retained for retry.`;
        await log(message, paths.logPath);
        await recordFailureSafely(key, opts.sessionId, 'episode-write', message, paths, deps);
        return outcome('failed', 'episode-write', saved, skipped);
      }
    }

    try {
      await recordExtractionSuccess(
        key,
        opts.sessionId,
        transcript.lastUuid,
        paths,
        deps.now(),
      );
    } catch (error) {
      await log(`Writes completed but cursor state could not be saved (${errorCode(error)}).`, paths.logPath);
      return outcome('failed', 'state-io', saved, skipped);
    }

    await log(`Done: ${saved} saved, ${skipped} skipped.`, paths.logPath);
    return outcome('success', undefined, saved, skipped);
  } catch (error) {
    // A Stop hook must never fail the host application. Keep unexpected errors
    // observable and retain the cursor so a later, bounded retry can recover.
    const message = `Unexpected extraction failure (${errorCode(error)}); cursor retained for retry.`;
    await log(message, paths.logPath);
    await recordFailureSafely(key, opts.sessionId, 'state-io', message, paths, deps);
    return outcome('failed', 'state-io');
  } finally {
    try {
      await lease.release();
    } catch (error) {
      await log(`Could not release extraction lock (${errorCode(error)}).`, paths.logPath);
    }
  }
}

export interface ExtractionHealth {
  stateVersion: number;
  transcriptCount: number;
  latestAttemptAt?: string;
  latestSuccessAt?: string;
  backlogCount: number;
  retryCount: number;
  lastError?: { kind: ExtractionFailureKind; at: string; message: string; status?: number };
  stateError?: string;
  activeLocks: number;
  staleLocks: number;
  credentialsAvailable: boolean;
  credentialSource: string;
  credentialWarning?: string;
}

export async function getExtractionHealth(opts: {
  paths?: Partial<ExtractPaths>;
  resolveAuth?: typeof resolveAuth;
  now?: Date;
} = {}): Promise<ExtractionHealth> {
  const [state, auth] = await Promise.all([
    getExtractionStateHealth(opts.paths, opts.now),
    (opts.resolveAuth ?? resolveAuth)(),
  ]);
  return {
    ...state,
    credentialsAvailable: auth.kind !== 'none' && Boolean(auth.value),
    credentialSource: auth.source,
    credentialWarning: auth.warning ? redactTokens(auth.warning) : undefined,
  };
}
