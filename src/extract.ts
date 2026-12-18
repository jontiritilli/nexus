import { readFile, appendFile, writeFile, mkdir, readdir } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join } from 'path';
import {
  saveMemory,
  getVaultPath,
  getMemory,
  listMemories,
  updateMemory,
  supersedeMemory,
  deleteMemory,
  applyFeedback,
  type Memory,
  type MemoryUpdatePatch,
} from './vault.js';
import { applyLifecycleOp, recordRestatement, type LifecycleContext, type LifecycleResult } from './lifecycle.js';
import { memoryRevision } from './revision.js';
import { TombstonedClaimError } from './tombstones.js';
import { isMemoryVisible, type MemoryCitation } from './memory-schema.js';
import { readEvents } from './provenance.js';
import { readSessionInjections } from './metrics.js';
import { createCitationChecker, verifiedCitations } from './citations.js';
import { MemoryContentRejectedError } from './content-guards.js';
import { saveEpisode } from './episodes.js';
import { embed, memoryEmbedText, searchSimilar } from './embeddings.js';
import { callClaude, lastLLMFailure, describeLLMFailure, parseLLMJson, resolveModel } from './llm.js';
import { deriveProjectFromCwd, sameProject } from './project.js';
import { resolveAuth, redactTokens } from './auth.js';
import {
  acquireTranscriptLease,
  beginExtractionAttempt,
  claimLegacyCursor,
  extractionGate,
  getExtractionStateHealth,
  getTranscriptExtractState,
  recordExtractionFailure,
  recordPendingExtractionPlan,
  recordExtractionSuccess,
  resolveExtractPaths,
  transcriptKey,
  type ExtractPaths,
  type ExtractionFailureKind,
} from './extract-state.js';
import {
  deterministicExtractionEpisodeId,
  deterministicExtractionFeedbackId,
  deterministicExtractionMemoryId,
  validateExtractionPlan,
  type ExtractedMemoryDraft,
  type ExtractionAction,
  type ExtractionModelResult,
} from './extraction-actions.js';

export const SIMILARITY_THRESHOLD = 0.9;
const EXTRACT_METRICS_CAP = 1000;

const DEFAULT_EXTRACT_MODEL = 'claude-haiku-4-5';
const MAX_FEEDBACK_TARGETS = 30;
// The context hook records an injection just before the prompt it answers is
// written to the transcript, so the window opens slightly before the first turn.
const INJECTION_LEAD_MS = 2 * 60 * 1000;
const INJECTION_TRAIL_MS = 60 * 1000;

function resolveExtractModel(): string {
  return (
    resolveModel(process.env.NEXUS_EXTRACT_MODEL, 'haiku', DEFAULT_EXTRACT_MODEL)
  );
}

// The Stop event payload Claude Code writes to stdin
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- documents the payload shape
interface StopEvent {
  transcript_path?: string;
  session_id?: string;
  cwd?: string;
}

interface TranscriptMessage {
  type: 'user' | 'assistant';
  message: {
    role?: string;
    content: string | Array<{ type: string; text?: string }>;
  };
  uuid?: string;
  timestamp?: string;
}

export interface TranscriptTurn {
  role: 'user' | 'assistant';
  text: string;
  uuid?: string;
  timestamp?: string;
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

// Codex rollout records: { type: 'response_item', timestamp, payload: { type:
// 'message', id, role, content: [{ type: 'input_text' | 'output_text', text }] } }.
interface CodexRecord {
  type?: string;
  timestamp?: string;
  payload?: {
    type?: string;
    id?: string;
    role?: string;
    content?: Array<{ type?: string; text?: string }>;
  };
}

// Codex injects instructions and environment blocks as user messages.
const CODEX_INJECTED = /^(?:# AGENTS\.md instructions|<([a-z_]+)>[\s\S]*<\/\1>\s*$)/;

function codexMessage(record: CodexRecord): TranscriptMessage | null {
  const payload = record.payload;
  if (record.type !== 'response_item' || payload?.type !== 'message') return null;
  if (payload.role !== 'user' && payload.role !== 'assistant') return null;
  const text = (payload.content ?? [])
    .filter((block) => (block.type === 'input_text' || block.type === 'output_text') && block.text)
    .map((block) => block.text!.trim())
    .filter((part) => !(payload.role === 'user' && CODEX_INJECTED.test(part)))
    .join('\n');
  return {
    type: payload.role,
    message: { content: text },
    ...(payload.id ? { uuid: payload.id } : {}),
    ...(record.timestamp ? { timestamp: record.timestamp } : {}),
  };
}

/**
 * Locate a Codex rollout transcript by session ID when a Stop event does not
 * carry `transcript_path`. Rollouts live at
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<session id>.jsonl`;
 * the newest day directories are searched first.
 */
export async function findCodexTranscript(
  sessionId: string,
  codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'),
): Promise<string | undefined> {
  if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) return undefined;
  const suffix = `-${sessionId}.jsonl`;
  const sorted = async (dir: string) => (await readdir(dir).catch(() => [] as string[])).sort().reverse();
  const root = join(codexHome, 'sessions');
  for (const year of await sorted(root)) {
    for (const month of await sorted(join(root, year))) {
      for (const day of await sorted(join(root, year, month))) {
        const match = (await sorted(join(root, year, month, day))).find((name) => name.endsWith(suffix));
        if (match) return join(root, year, month, day, match);
      }
    }
  }
  return undefined;
}

/** Which harness wrote a transcript, judged from its record shapes. */
export function transcriptHarness(lines: string[]): 'claude-code' | 'codex' {
  for (const line of lines.slice(0, 50)) {
    try {
      const type = (JSON.parse(line) as { type?: string }).type;
      if (type === 'session_meta' || type === 'response_item' || type === 'turn_context') return 'codex';
      if (type === 'user' || type === 'assistant') return 'claude-code';
    } catch {
      // keep scanning
    }
  }
  return 'claude-code';
}

export function readTranscriptTurns(
  lines: string[],
  sinceUuid?: string,
): {
  turns: TranscriptTurn[];
  lastUuid: string | undefined;
  cursorFound: boolean;
} {
  const records = lines
    .map((line): TranscriptMessage | null => {
      try {
        const record = JSON.parse(line) as TranscriptMessage & CodexRecord;
        if (record.type === 'user' || record.type === 'assistant') return record;
        return codexMessage(record);
      } catch {
        return null;
      }
    })
    .filter((record): record is TranscriptMessage => record !== null);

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
    return {
      role: r.type as 'user' | 'assistant',
      text: text.slice(0, 2000),
      ...(r.uuid ? { uuid: r.uuid } : {}),
      ...(typeof r.timestamp === 'string' ? { timestamp: r.timestamp } : {}),
    };
  }).filter((t) => t.text.length > 0);

  const lastUuid = turns.at(-1)?.uuid;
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
- Return one explicit action for each durable fact: create, update, supersede, retract, or ignore
- Prefer update for clearer or additive knowledge with the same meaning
- Prefer supersede when a newer fact invalidates an existing memory
- Create only when no compatible candidate exists
- Use only candidate IDs exactly as supplied; never invent an update or supersede ID
- Every create, update, supersede, and retract must cite evidence_refs from the bracketed transcript turn UUIDs
- Use retract when the conversation shows a stored claim is false: with no replacement "content" the memory is removed
  only if the USER says so in a cited user turn, or "contradicted_by" names a candidate that states the opposite;
  otherwise it is only marked contested. With replacement "content" only the bad "claim" is cut out of the memory
  and its other claims are kept. Cite a user turn only when the user said it. Never retract on a hunch
- Contested candidates are memories under doubt: update one when the user confirms it
- Never change type, tier, or project
- Never reduce sensitivity or make injection_policy less restrictive; the only values are automatic and on_request, and sensitive memories use on_request
- Skip ephemeral task details, in-progress work, and debugging steps
- An episode should only be saved if meaningful work landed (code committed, design finalized, non-obvious insight established)
- If nothing worth saving was discussed, return an ignore action and null episode

FEEDBACK ON INJECTED MEMORIES:
- INJECTED MEMORIES were shown to the assistant as context during these turns
- Return a feedback action only when the conversation shows how a memory fared:
  helpful = the assistant visibly relied on it and it held up, or the user confirmed it
  wrong = the user corrected it or the conversation contradicted it
  stale = it was true once but the conversation shows it is now outdated
- Silence is not a verdict: give no feedback for memories the conversation did not touch
- Feedback must cite evidence_refs from the transcript turn UUIDs
- Use only injected memory IDs exactly as supplied; at most one verdict per memory
- When a memory needs new content, use update or supersede on a candidate instead of feedback

DERIVATION LEVEL (optional on create and supersede):
- "level": "explicit" when the user or conversation states the fact directly
- "level": "deductive" when it follows from specific facts; list the supporting candidate IDs in "derived_from"
- "level": "inductive" for a generalization across at least two candidate memories, listed in "derived_from";
  only generalize when several candidates genuinely show the same tendency

CODE CITATIONS:
- When a memory describes this repository's code (a convention, command, file, or behavior), add
  "citations": [{"file": "path/relative/to/repo/root", "line_start": 1, "symbol": "name"}]
- Cite only paths and symbols that appear in the conversation; never invent them
- line_start, line_end, and symbol are optional; omit citations for memories not about code

Respond ONLY with valid JSON matching this schema exactly:
{
  "actions": [
    { "action": "create", "memory": {
      "content": "plain text durable memory",
      "type": "preference|pattern|context|style|decision",
      "title": "short display name",
      "confidence": 0.5,
      "tags": ["tag1"],
      "summary": "concise retrieval summary",
      "observed_at": "ISO-8601 timestamp",
      "evidence_refs": ["exact-turn-uuid"],
      "citations": [{"file": "src/example.ts", "line_start": 10, "symbol": "exampleFn"}],
      "level": "explicit|deductive|inductive",
      "derived_from": ["candidate-id"],
      "sensitivity": "normal|personal|confidential|restricted",
      "injection_policy": "automatic|on_request"
    } },
    { "action": "update", "id": "candidate-id", "patch": {
      "content": "updated memory body",
      "summary": "updated summary",
      "evidence_refs": ["exact-turn-uuid"]
    } },
    { "action": "supersede", "id": "candidate-id", "replacement": {
      "content": "replacement memory body",
      "type": "same type as candidate",
      "title": "short display name",
      "confidence": 0.8,
      "tags": ["tag1"],
      "summary": "concise retrieval summary",
      "observed_at": "ISO-8601 timestamp",
      "evidence_refs": ["exact-turn-uuid"],
      "sensitivity": "normal|personal|confidential|restricted",
      "injection_policy": "automatic|on_request"
    } },
    { "action": "retract", "id": "candidate-id", "reason": "why the claim is false",
      "evidence_refs": ["exact-turn-uuid"], "claim": "the false sentence (optional)",
      "content": "memory body without the false claim (optional)", "contradicted_by": "candidate-id (optional)" },
    { "action": "feedback", "id": "injected-memory-id", "outcome": "helpful|wrong|stale",
      "evidence_refs": ["exact-turn-uuid"], "reason": "what in the conversation shows this" },
    { "action": "ignore", "reason": "why no durable change is appropriate" }
  ],
  "episode": {
    "title": "Short episode title",
    "summary": "Narrative summary of what happened and outcomes",
    "tags": ["tag1", "tag2"]
  }
}

If no episode should be saved, set "episode" to null.`;

export function buildExtractionUserMessage(
  turns: TranscriptTurn[],
  existingMemories: Memory[],
  injectedMemories: Memory[] = [],
): string {
  const existing = existingMemories
    .slice(0, 40)
    .map((memory) => JSON.stringify({
      id: memory.id,
      type: memory.type,
      tier: memory.tier,
      project: memory.canonical_project_id,
      title: memory.title,
      summary: memory.summary,
      status: memory.status,
      observed_at: memory.observed_at,
      valid_from: memory.valid_from,
      expires_at: memory.expires_at,
      confidence: memory.confidence,
      evidence_refs: memory.evidence_refs,
      sensitivity: memory.sensitivity,
      injection_policy: memory.injection_policy,
      content: memory.content.slice(0, 1200),
    }))
    .join('\n');

  const injected = injectedMemories
    .slice(0, MAX_FEEDBACK_TARGETS)
    .map((memory) => JSON.stringify({
      id: memory.id,
      type: memory.type,
      title: memory.title,
      summary: memory.summary,
      content: memory.content.slice(0, 600),
    }))
    .join('\n');

  const convo = turns
    .map((turn) => `${turn.role.toUpperCase()} [turn:${turn.uuid ?? 'unavailable'}]: ${turn.text}`)
    .join('\n\n');

  const injectedSection = injected
    ? `\nINJECTED MEMORIES (use only these IDs for feedback):\n${injected}\n`
    : '';

  return `MEMORY CANDIDATES (use only these IDs for update or supersede):
${existing || '(none yet)'}
${injectedSection}
CONVERSATION:
${convo}`;
}

export function parseResult(raw: string): ExtractionModelResult | null {
  const parsed = parseLLMJson<ExtractionModelResult>(raw);
  if (!parsed || (!Array.isArray(parsed.actions) && !Array.isArray(parsed.memories))) return null;
  return parsed;
}

function candidateText(memory: Memory): string {
  return [memory.title, memory.summary, memory.tags.join(' '), memory.content]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

function queryTokens(turns: TranscriptTurn[]): string[] {
  return [...new Set(
    turns
      .flatMap((turn) => turn.text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [])
      .filter((token) => !['about', 'after', 'again', 'from', 'have', 'that', 'this', 'with', 'would'].includes(token)),
  )].slice(0, 120);
}

/** Select a bounded union of lexical and semantic candidates for model actions. */
export async function selectExtractionCandidates(
  vaultPath: string,
  turns: TranscriptTurn[],
  memories: Memory[],
  deps: { embed: typeof embed; searchSimilar: typeof searchSimilar } = { embed, searchSimilar },
  limit = 40,
): Promise<Memory[]> {
  if (memories.length <= limit) return memories;
  const tokens = queryTokens(turns);
  const lexical = memories
    .map((memory) => {
      const text = candidateText(memory);
      const score = tokens.reduce((total, token) => total + (text.includes(token) ? 1 : 0), 0);
      return { memory, score };
    })
    .sort((left, right) =>
      right.score - left.score ||
      right.memory.weight - left.memory.weight ||
      Date.parse(right.memory.last_accessed) - Date.parse(left.memory.last_accessed),
    )
    .slice(0, limit)
    .map(({ memory }) => memory);

  let semantic: Memory[] = [];
  try {
    const query = turns.map((turn) => turn.text).join('\n').slice(-8_000);
    const vector = await deps.embed(query);
    const scopedProject = memories.find((memory) => memory.tier === 'project');
    const hits = await deps.searchSimilar(vaultPath, vector, {
      limit: limit * 2,
      scopeProject: scopedProject?.canonical_project_id || scopedProject?.project || '',
      visibility: 'automatic',
    });
    const eligible = new Map(memories.map((memory) => [memory.id, memory]));
    semantic = hits
      .map((hit) => eligible.get(hit.id))
      .filter((memory): memory is Memory => Boolean(memory));
  } catch {
    // The vector index is optional. Lexical candidates remain sufficient for a safe plan.
  }

  const selected: Memory[] = [];
  const seen = new Set<string>();
  const add = (memory: Memory | undefined) => {
    if (!memory || seen.has(memory.id) || selected.length >= limit) return;
    seen.add(memory.id);
    selected.push(memory);
  };
  for (let index = 0; selected.length < limit; index++) {
    const before = selected.length;
    add(semantic[index]);
    add(lexical[index]);
    if (selected.length === before && index >= semantic.length && index >= lexical.length) break;
  }
  return selected;
}

export async function isSimilarToExisting(
  vaultPath: string,
  candidate: Pick<ExtractedMemoryDraft, 'content' | 'tags'>,
  threshold: number,
  deps: {
    embed: typeof embed;
    searchSimilar: typeof searchSimilar;
    log: typeof log;
  } = { embed, searchSimilar, log },
  searchOptions: NonNullable<Parameters<typeof searchSimilar>[2]> = {},
): Promise<{ id: string; score: number } | null> {
  try {
    const vec = await deps.embed(memoryEmbedText(candidate));
    const hits = await deps.searchSimilar(vaultPath, vec, {
      ...searchOptions,
      limit: 1,
      visibility: searchOptions.visibility ?? 'request',
    });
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
  memories: Array<Pick<ExtractedMemoryDraft, 'content' | 'tags'>>,
  threshold: number,
  check = isSimilarToExisting,
  searchOptions: NonNullable<Parameters<typeof searchSimilar>[2]> = {},
): Promise<Array<{ id: string; score: number } | null>> {
  return Promise.all(memories.map((memory) =>
    check(vaultPath, memory, threshold, undefined, searchOptions),
  ));
}

function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length !== right.length || left.length === 0) return -1;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    dot += left[index] * right[index];
    leftNorm += left[index] ** 2;
    rightNorm += right[index] ** 2;
  }
  if (leftNorm === 0 || rightNorm === 0) return -1;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

/** Keep the first semantic representative when one model response repeats itself. */
export async function findIntraBatchDuplicates(
  memories: Array<Pick<ExtractedMemoryDraft, 'content' | 'tags'>>,
  threshold: number,
  embedder: typeof embed = embed,
): Promise<boolean[]> {
  if (memories.length < 2) return memories.map(() => false);
  try {
    const vectors = await Promise.all(
      memories.map((memory) => embedder(memoryEmbedText(memory))),
    );
    const duplicates = memories.map(() => false);
    for (let index = 0; index < vectors.length; index++) {
      if (duplicates[index]) continue;
      for (let candidate = index + 1; candidate < vectors.length; candidate++) {
        if (
          !duplicates[candidate] &&
          cosineSimilarity(vectors[index], vectors[candidate]) >= threshold
        ) {
          duplicates[candidate] = true;
        }
      }
    }
    return duplicates;
  } catch {
    // Exact plan validation still provides a deterministic fallback.
    return memories.map(() => false);
  }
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
  /** Validated-use verdicts applied to injected memories. */
  feedback?: number;
  transcriptKey: string;
}

export interface ExtractDependencies {
  callClaude: typeof callClaude;
  lastLLMFailure: typeof lastLLMFailure;
  getVaultPath: typeof getVaultPath;
  getMemory: typeof getMemory;
  listMemories: typeof listMemories;
  saveMemory: typeof saveMemory;
  updateMemory: typeof updateMemory;
  supersedeMemory: typeof supersedeMemory;
  deleteMemory: typeof deleteMemory;
  saveEpisode: typeof saveEpisode;
  applyFeedback: typeof applyFeedback;
  readEvents: typeof readEvents;
  readSessionInjections: typeof readSessionInjections;
  findBatchDuplicates: typeof findBatchDuplicates;
  findIntraBatchDuplicates: typeof findIntraBatchDuplicates;
  embed: typeof embed;
  searchSimilar: typeof searchSimilar;
  now: () => Date;
  random: () => number;
}

const DEFAULT_EXTRACT_DEPENDENCIES: ExtractDependencies = {
  callClaude,
  lastLLMFailure,
  getVaultPath,
  getMemory,
  listMemories,
  saveMemory,
  updateMemory,
  supersedeMemory,
  deleteMemory,
  saveEpisode,
  applyFeedback,
  readEvents,
  readSessionInjections,
  findBatchDuplicates,
  findIntraBatchDuplicates,
  embed,
  searchSimilar,
  now: () => new Date(),
  random: Math.random,
};

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'I/O error';
}

async function injectedDuringTurns(
  sessionId: string | undefined,
  turns: TranscriptTurn[],
  deps: Pick<ExtractDependencies, 'readSessionInjections' | 'getMemory'>,
): Promise<Memory[]> {
  if (!sessionId) return [];
  const times = turns
    .map((turn) => Date.parse(turn.timestamp ?? ''))
    .filter((ms) => Number.isFinite(ms));
  if (!times.length) return [];
  const ids = await deps.readSessionInjections(
    sessionId,
    Math.min(...times) - INJECTION_LEAD_MS,
    Math.max(...times) + INJECTION_TRAIL_MS,
  );
  const memories = await Promise.all(ids.slice(0, MAX_FEEDBACK_TARGETS).map((id) => deps.getMemory(id)));
  return memories.filter((memory): memory is Memory => Boolean(memory));
}

function safeRevision(memory: Memory): string | undefined {
  try {
    return memoryRevision(memory);
  } catch {
    return undefined;
  }
}

function sameStringValues(left: string[], right: string[]): boolean {
  const leftValues = [...new Set(left)].sort();
  const rightValues = [...new Set(right)].sort();
  return leftValues.length === rightValues.length &&
    leftValues.every((value, index) => value === rightValues[index]);
}

function memoryMatchesPatch(memory: Memory, patch: MemoryUpdatePatch): boolean {
  return Object.entries(patch).every(([field, expected]) => {
    const current = memory[field as keyof Memory];
    if (Array.isArray(expected)) {
      const keys = (values: unknown[]) => values.map((value) => (
        typeof value === 'string' ? value : JSON.stringify(value)
      ));
      return Array.isArray(current) && sameStringValues(keys(current), keys(expected));
    }
    if (field === 'content' || field === 'summary') {
      return typeof current === 'string' && current.trim() === String(expected).trim();
    }
    if ((field === 'valid_from' || field === 'expires_at') && expected === '') {
      return current === undefined;
    }
    return current === expected;
  });
}

function memoryMatchesDraft(
  memory: Memory,
  draft: ExtractedMemoryDraft,
  tier: Memory['tier'],
  project: string,
): boolean {
  return memory.type === draft.type &&
    memory.tier === tier &&
    (tier === 'global' || sameProject(memory.canonical_project_id, project)) &&
    memory.status === 'active' &&
    memory.content.trim() === draft.content.trim() &&
    memory.title === draft.title &&
    memory.confidence === draft.confidence &&
    sameStringValues(memory.tags, draft.tags) &&
    memory.summary === draft.summary &&
    memory.observed_at === draft.observed_at &&
    memory.valid_from === draft.valid_from &&
    memory.expires_at === draft.expires_at &&
    memory.sensitivity === draft.sensitivity &&
    memory.injection_policy === draft.injection_policy &&
    draft.evidence_refs.every((ref) => memory.evidence_refs.includes(ref));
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
    feedback = 0,
  ): ExtractOutcome => ({
    status,
    reason,
    saved,
    skipped,
    ...(feedback ? { feedback } : {}),
    transcriptKey: key,
  });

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
    const observer = `${transcriptHarness(lines)}:extract`;
    let vaultPath: string;
    let existing;
    try {
      vaultPath = await deps.getVaultPath();
      // Contested records are withheld from injection but stay update candidates,
      // so new evidence can resolve them (N7 D6).
      existing = (await deps.listMemories({
        scopeProject: project,
        visibility: 'audit',
      })).filter((memory) => (
        isMemoryVisible(memory, 'automatic') ||
        (memory.status === 'contested' && memory.injection_policy === 'automatic')
      ));
    } catch (error) {
      const message = `Vault could not be read (${errorCode(error)}).`;
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'vault-io', message, paths, deps);
      return outcome('failed', 'vault-io');
    }
    const turnIds = transcript.turns
      .map((turn) => turn.uuid)
      .filter((uuid): uuid is string => Boolean(uuid));
    if (turnIds.length !== transcript.turns.length) {
      const message = 'New transcript content has turns without stable UUIDs; refusing ungrounded writes.';
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'transcript-io', message, paths, deps);
      return outcome('failed', 'transcript-io');
    }

    let pendingPlan;
    try {
      pendingPlan = (await getTranscriptExtractState(key, paths)).state?.pending_plan;
    } catch (error) {
      const message = `Extraction state could not be refreshed (${errorCode(error)}).`;
      await recordFailureSafely(key, opts.sessionId, 'state-io', message, paths, deps);
      return outcome('failed', 'state-io');
    }

    let candidates: Memory[];
    let injectedIds: string[];
    let result: ExtractionModelResult;
    let planCursor = transcript.lastUuid;
    if (pendingPlan) {
      planCursor = pendingPlan.cursor;
      if (!turnIds.includes(planCursor)) {
        const message = 'Pending extraction cursor is no longer present in the transcript.';
        await recordFailureSafely(key, opts.sessionId, 'state-io', message, paths, deps);
        return outcome('failed', 'state-io');
      }
      try {
        const resolved = await Promise.all(
          pendingPlan.candidate_ids.map((id) => deps.getMemory(id)),
        );
        candidates = resolved.filter((memory): memory is Memory => Boolean(memory));
      } catch (error) {
        const message = `Pending extraction candidates could not be read (${errorCode(error)}).`;
        await recordFailureSafely(key, opts.sessionId, 'vault-io', message, paths, deps);
        return outcome('failed', 'vault-io');
      }
      if (!pendingPlan.result || typeof pendingPlan.result !== 'object') {
        const message = 'Stored extraction plan is invalid; refusing partial-plan replay.';
        await recordFailureSafely(key, opts.sessionId, 'state-io', message, paths, deps);
        return outcome('failed', 'state-io');
      }
      result = pendingPlan.result as ExtractionModelResult;
      injectedIds = pendingPlan.injected_ids ?? [];
      await log(`Resuming validated extraction plan at cursor ${planCursor}.`, paths.logPath);
    } else {
      candidates = await selectExtractionCandidates(
        vaultPath,
        transcript.turns,
        existing,
        { embed: deps.embed, searchSimilar: deps.searchSimilar },
      );
      let injected: Memory[];
      try {
        injected = await injectedDuringTurns(opts.sessionId, transcript.turns, deps);
      } catch (error) {
        // Feedback is optional; a metrics read failure must not block extraction.
        await log(`Injected memories unavailable for feedback (${errorCode(error)}).`, paths.logPath);
        injected = [];
      }
      injectedIds = injected.map((memory) => memory.id);
      const model = resolveExtractModel();
      const userMessage = buildExtractionUserMessage(transcript.turns, candidates, injected);
      await log(
        `Extracting ${transcript.turns.length} new turns with ${candidates.length} candidates and ${injectedIds.length} injected (session: ${opts.sessionId ?? 'unknown'}, transcript: ${key}, model: ${model}).`,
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

      const parsed = parseResult(response.text);
      if (!parsed) {
        const message = 'Claude returned malformed extraction JSON.';
        await log(message, paths.logPath);
        await recordFailureSafely(key, opts.sessionId, 'parse', message, paths, deps);
        return outcome('failed', 'parse');
      }
      result = parsed;
    }

    const planNow = pendingPlan ? new Date(pendingPlan.created_at) : deps.now();
    const plan = validateExtractionPlan(result, {
      candidates,
      project,
      turnIds,
      nowIso: planNow.toISOString(),
      injectedIds,
      userTurnIds: transcript.turns
        .filter((turn) => turn.role === 'user')
        .map((turn) => turn.uuid)
        .filter((uuid): uuid is string => Boolean(uuid)),
    });
    if (!plan.ok) {
      const message = `Claude returned an invalid extraction plan: ${plan.error}`;
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'parse', message, paths, deps);
      return outcome('failed', 'parse');
    }

    if (!pendingPlan) {
      try {
        await recordPendingExtractionPlan(key, opts.sessionId, {
          cursor: planCursor,
          candidate_ids: candidates.map((memory) => memory.id),
          injected_ids: injectedIds,
          result,
        }, paths, planNow);
      } catch (error) {
        const message = `Validated extraction plan could not be persisted (${errorCode(error)}).`;
        await log(message, paths.logPath);
        await recordFailureSafely(key, opts.sessionId, 'state-io', message, paths, deps);
        return outcome('failed', 'state-io');
      }
    }

    let saved = 0;
    let skipped = plan.collapsed;
    let feedbackApplied = 0;
    const checkCitations = createCitationChecker();
    const withVerifiedCitations = <T extends { citations?: MemoryCitation[] }>(draft: T, projectId: string): T => {
      if (!draft.citations) return draft;
      const citations = verifiedCitations(draft.citations, projectId, checkCitations);
      const { citations: _proposed, ...rest } = draft;
      return (citations.length ? { ...rest, citations } : rest) as T;
    };
    if (plan.droppedFeedback) {
      await log(`Dropped ${plan.droppedFeedback} uncited or invalid feedback verdict(s).`, paths.logPath);
    }
    const savedMemoryIds: string[] = [];
    const createActions = plan.actions.filter(
      (action): action is Extract<ExtractionAction, { action: 'create' }> => action.action === 'create',
    );
    let dedupResults: Array<{ id: string; score: number } | null>;
    let intraBatchDuplicates: boolean[];
    try {
      [dedupResults, intraBatchDuplicates] = await Promise.all([
        deps.findBatchDuplicates(
          vaultPath,
          createActions.map((action) => action.memory),
          SIMILARITY_THRESHOLD,
          undefined,
          { scopeProject: tier === 'project' ? project : '', visibility: 'automatic' },
        ),
        deps.findIntraBatchDuplicates(
          createActions.map((action) => action.memory),
          SIMILARITY_THRESHOLD,
          deps.embed,
        ),
      ]);
    } catch (error) {
      const message = `Candidate comparison failed (${errorCode(error)}).`;
      await log(message, paths.logPath);
      await recordFailureSafely(key, opts.sessionId, 'vault-io', message, paths, deps);
      return outcome('failed', 'vault-io', saved, skipped);
    }
    const eligibleDuplicateIds = new Set(existing.map((memory) => memory.id));
    let createIndex = 0;
    const candidateRevisions = new Map(candidates.map((memory) => [memory.id, safeRevision(memory)]));
    const lifecycleFor = (actionIndex: number): LifecycleContext => ({
      actor: 'extract',
      observer,
      sessionId: opts.sessionId,
      source: 'extract',
      key: `${key}\0${planCursor}\0${actionIndex}`,
      deps: {
        getVaultPath: deps.getVaultPath,
        getMemory: deps.getMemory,
        saveMemory: deps.saveMemory,
        updateMemory: deps.updateMemory,
        supersedeMemory: deps.supersedeMemory,
        deleteMemory: deps.deleteMemory,
      },
    });
    // A repeat statement of an existing fact is a new source for it (D7).
    for (const repeat of plan.restated) {
      try {
        await recordRestatement(repeat.id, { sessionId: opts.sessionId, observer }, repeat.evidence_refs, vaultPath);
      } catch {
        // Corroboration is advisory; a failed provenance write never blocks extraction.
      }
    }
    const dropAction = async (action: string, result: Extract<LifecycleResult, { status: 'dropped' }>) => {
      await log(`Dropped ${action} action (${result.reason}): ${result.detail}`, paths.logPath);
      skipped++;
    };

    for (const [actionIndex, action] of plan.actions.entries()) {
      if (action.action === 'ignore') {
        skipped++;
        continue;
      }

      try {
        if (action.action === 'feedback') {
          const feedbackId = deterministicExtractionFeedbackId(key, planCursor, action.id, action.outcome);
          const prior = await deps.readEvents(vaultPath, { memoryId: action.id });
          if (prior.some((event) => event.feedback_id === feedbackId)) {
            skipped++;
            continue;
          }
          const judged = await deps.applyFeedback(action.id, action.outcome, {
            source: 'extract',
            sessionId: opts.sessionId,
            evidenceRefs: action.evidence_refs,
            feedbackId,
          });
          if (!judged) {
            await log(`Feedback target ${action.id} no longer exists; verdict skipped.`, paths.logPath);
            skipped++;
            continue;
          }
          await log(`Feedback ${action.outcome} on ${action.id}.`, paths.logPath);
          feedbackApplied++;
          continue;
        }

        if (action.action === 'create') {
          const id = deterministicExtractionMemoryId(
            key,
            planCursor,
            actionIndex,
            action.memory.content,
          );
          const duplicate = dedupResults[createIndex];
          const batchDuplicate = intraBatchDuplicates[createIndex++];
          if (batchDuplicate) {
            await log(`Skipped duplicate extraction candidate: "${action.memory.title}".`, paths.logPath);
            skipped++;
            continue;
          }
          if (duplicate && duplicate.id !== id && eligibleDuplicateIds.has(duplicate.id)) {
            await log(
              `Skipped "${action.memory.title}" — similar to existing ${duplicate.id} (${duplicate.score.toFixed(4)}).`,
              paths.logPath,
            );
            await recordRestatement(
              duplicate.id,
              { sessionId: opts.sessionId, observer },
              action.memory.evidence_refs,
              vaultPath,
            ).catch(() => false);
            skipped++;
            continue;
          }

          const prior = await deps.getMemory(id);
          if (prior) {
            if (!memoryMatchesDraft(prior, action.memory, tier, project)) {
              throw new Error(`Deterministic memory ID collision: ${id}`);
            }
            savedMemoryIds.push(id);
            skipped++;
            continue;
          }
          const createResult = await applyLifecycleOp({
            type: 'create',
            memory: {
              ...withVerifiedCitations(action.memory, project),
              id,
              tier,
              project,
              status: 'active',
              source: 'extract',
              session_id: opts.sessionId,
              observer,
              weight: 0.5,
            },
          }, lifecycleFor(actionIndex));
          if (createResult.status === 'dropped') {
            await dropAction('create', createResult);
            continue;
          }
          const created = createResult.status === 'applied' ? createResult.memory! : prior ?? { id };
          savedMemoryIds.push(created.id);
          await log(`Created memory: "${action.memory.title}" (${action.memory.type}).`, paths.logPath);
          saved++;
          continue;
        }

        if (action.action === 'update') {
          const current = await deps.getMemory(action.id);
          if (!current) throw new Error(`Update target disappeared: ${action.id}`);
          savedMemoryIds.push(action.id);
          const patch = withVerifiedCitations(action.patch, current.canonical_project_id);
          // A contested record is resolved by new evidence even when the text is unchanged.
          if (current.status !== 'contested' && memoryMatchesPatch(current, patch)) {
            skipped++;
            continue;
          }
          const updated = await applyLifecycleOp({
            type: 'update',
            id: action.id,
            patch,
            evidenceRefs: action.patch.evidence_refs,
            userStated: action.user_stated,
            ...(candidateRevisions.get(action.id) ? { expectRevision: candidateRevisions.get(action.id) } : {}),
          }, lifecycleFor(actionIndex));
          if (updated.status === 'dropped') {
            await dropAction('update', updated);
            continue;
          }
          if (updated.status === 'duplicate') {
            skipped++;
            continue;
          }
          await log(
            updated.outcome === 'resolved'
              ? `Resolved contested memory: ${action.id}.`
              : `Updated memory: ${action.id}.`,
            paths.logPath,
          );
          saved++;
          continue;
        }

        if (action.action === 'retract') {
          savedMemoryIds.push(action.id);
          const retracted = await applyLifecycleOp({
            type: 'retract',
            id: action.id,
            reason: action.reason,
            evidenceRefs: action.evidence_refs,
            claim: action.claim,
            content: action.content,
            contradictedBy: action.contradicted_by,
            userStated: action.user_stated,
            ...(candidateRevisions.get(action.id) ? { expectRevision: candidateRevisions.get(action.id) } : {}),
          }, lifecycleFor(actionIndex));
          if (retracted.status === 'dropped') {
            await dropAction('retract', retracted);
            continue;
          }
          if (retracted.status === 'duplicate' || retracted.outcome === 'unchanged') {
            skipped++;
            continue;
          }
          await log(`Retraction of ${action.id}: ${retracted.outcome}.`, paths.logPath);
          saved++;
          continue;
        }

        const predecessor = await deps.getMemory(action.id);
        if (!predecessor) throw new Error(`Supersession target disappeared: ${action.id}`);
        const successorId = deterministicExtractionMemoryId(
          key,
          planCursor,
          actionIndex,
          action.replacement.content,
        );
        const existingSuccessor = await deps.getMemory(successorId);
        if (existingSuccessor) {
          if (!memoryMatchesDraft(
            existingSuccessor,
            action.replacement,
            predecessor.tier,
            predecessor.canonical_project_id,
          )) {
            throw new Error(`Deterministic memory ID collision: ${successorId}`);
          }
        }
        const superseded = await applyLifecycleOp({
          type: 'supersede',
          predecessorId: action.id,
          evidenceRefs: action.replacement.evidence_refs,
          reason: 'extraction replacement',
          userStated: action.user_stated,
          ...(candidateRevisions.get(action.id) ? { expectRevision: candidateRevisions.get(action.id) } : {}),
          replacement: {
            ...withVerifiedCitations(action.replacement, predecessor.canonical_project_id),
            id: successorId,
            tier: predecessor.tier,
            project: predecessor.project,
            canonical_project_id: predecessor.canonical_project_id,
            status: 'active',
            source: 'extract',
            session_id: opts.sessionId,
            observer,
            weight: predecessor.weight,
          },
        }, lifecycleFor(actionIndex));
        if (superseded.status === 'dropped') {
          await dropAction('supersede', superseded);
          continue;
        }
        if (superseded.status === 'duplicate') {
          savedMemoryIds.push(successorId);
          skipped++;
          continue;
        }
        savedMemoryIds.push(superseded.successor?.id ?? successorId);
        if (superseded.outcome === 'superseded') {
          await log(`Superseded memory ${action.id} with ${superseded.successor?.id ?? successorId}.`, paths.logPath);
          saved++;
        } else if (superseded.outcome === 'contested') {
          await log(`Contested memory ${action.id} and its replacement: ${superseded.reason}.`, paths.logPath);
          saved++;
        } else {
          skipped++;
        }
      } catch (error) {
        // Guarded content (credentials, control tokens) will never become
        // storable on retry; drop the action instead of blocking the cursor.
        if (error instanceof TombstonedClaimError) {
          await log(`Skipped ${action.action} action: the claim was deleted earlier.`, paths.logPath);
          skipped++;
          continue;
        }
        if (error instanceof MemoryContentRejectedError) {
          await log(`Skipped ${action.action} action: ${error.reasons.join(', ')}.`, paths.logPath);
          skipped++;
          continue;
        }
        const message = `Memory action failed (${errorCode(error)}); cursor retained for retry.`;
        await log(message, paths.logPath);
        await recordFailureSafely(key, opts.sessionId, 'memory-write', message, paths, deps);
        return outcome('failed', 'memory-write', saved, skipped, feedbackApplied);
      }
    }

    if (plan.episode) {
      try {
        await deps.saveEpisode({
          id: deterministicExtractionEpisodeId(key, planCursor),
          title: plan.episode.title,
          summary: plan.episode.summary,
          project: project || undefined,
          tags: plan.episode.tags,
          memoryIds: [...new Set(savedMemoryIds)],
        });
        await log(`Saved episode: "${plan.episode.title}".`, paths.logPath);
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
        planCursor,
        paths,
        deps.now(),
      );
    } catch (error) {
      await log(`Writes completed but cursor state could not be saved (${errorCode(error)}).`, paths.logPath);
      return outcome('failed', 'state-io', saved, skipped);
    }

    await log(`Done: ${saved} saved, ${skipped} skipped, ${feedbackApplied} feedback.`, paths.logPath);
    return outcome('success', undefined, saved, skipped, feedbackApplied);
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
