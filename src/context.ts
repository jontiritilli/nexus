import { isMemoryVisible, type MemoryVisibility } from './memory-schema.js';
import type { Memory } from './vault.js';
import type { CitationCheck } from './citations.js';

/**
 * Merges vector-similarity hits into the results set.
 * Iterates hits in order (highest similarity first), skipping:
 *   - ids already in `seen` (keyword results)
 *   - memories with confidence < 0.5
 * Mutates `seen` with every id it accepts.
 */
export function mergeSemanticHits(
  hits: Array<{ id: string; score: number }>,
  memMap: Map<string, Memory>,
  seen: Set<string>,
  minScore = 0.5,
  visibility: MemoryVisibility = 'request',
): Memory[] {
  const result: Memory[] = [];
  for (const { id, score } of hits) {
    if (score < minScore) continue;
    if (seen.has(id)) continue;
    const m = memMap.get(id);
    if (!m) continue;
    if (m.confidence < 0.5) continue;
    if (!isMemoryVisible(m, visibility)) continue;
    result.push(m);
    seen.add(id);
  }
  return result;
}

export interface CitationFilterResult<T> {
  kept: T[];
  /** IDs withheld because every resolvable citation failed. */
  blocked: string[];
  /** IDs kept despite some failed citations. */
  drifted: Set<string>;
  /** IDs whose every citation resolved; their injection counts as validated use. */
  validated: Set<string>;
}

/**
 * Memories whose cited code is entirely gone no longer describe the
 * repository, so they are withheld; partial drift is kept for annotation.
 * Order is preserved.
 */
export function filterByCitations<T extends Memory>(
  memories: T[],
  check: (memory: Memory) => CitationCheck,
): CitationFilterResult<T> {
  const kept: T[] = [];
  const blocked: string[] = [];
  const drifted = new Set<string>();
  const validated = new Set<string>();
  for (const memory of memories) {
    const result = check(memory);
    if (result.status === 'invalid') {
      blocked.push(memory.id);
      continue;
    }
    if (result.status === 'partial') drifted.add(memory.id);
    if (result.status === 'valid') validated.add(memory.id);
    kept.push(memory);
  }
  return { kept, blocked, drifted, validated };
}

export interface RelevanceFloor {
  /** Results scoring below this are dropped however few results there are. */
  minScore: number;
  /** Results scoring below this share of the best score are dropped. */
  relative: number;
}

// Calibrated on the live vault: a precise prompt scores its best matches 40 to
// 60, a vague one 3 to 20. Both limits cut the weak tail, not the strong head.
export const DEFAULT_RELEVANCE_FLOOR: RelevanceFloor = { minScore: 8, relative: 0.4 };

/** Read overrides from NEXUS_CONTEXT_MIN_SCORE and NEXUS_CONTEXT_RELATIVE_SCORE. */
export function relevanceFloorFromEnv(env: NodeJS.ProcessEnv = process.env): RelevanceFloor {
  const read = (value: string | undefined, fallback: number): number => {
    const parsed = value === undefined || value.trim() === '' ? NaN : Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    minScore: read(env.NEXUS_CONTEXT_MIN_SCORE, DEFAULT_RELEVANCE_FLOOR.minScore),
    relative: Math.min(1, read(env.NEXUS_CONTEXT_RELATIVE_SCORE, DEFAULT_RELEVANCE_FLOOR.relative)),
  };
}

/** Drop the weak tail of scored keyword results, keeping the order of what remains. */
export function applyRelevanceFloor<T extends { score: number }>(
  results: T[],
  floor: RelevanceFloor = DEFAULT_RELEVANCE_FLOOR,
): T[] {
  if (!results.length) return results;
  const top = Math.max(...results.map((result) => result.score));
  const limit = Math.max(floor.minScore, top * floor.relative);
  return results.filter((result) => result.score >= limit);
}

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 2200;
const HEADER = '[Nexus context]';
const TYPE_ORDER = ['preference', 'pattern', 'context', 'style', 'decision'];
const TYPE_LABELS: Record<string, string> = {
  preference: 'Preferences',
  pattern: 'Patterns',
  context: 'Context',
  style: 'Style',
  decision: 'Decisions',
};

/**
 * Conservative token estimate for budgeting injected text, labeled "estimated"
 * wherever it is shown. Calibrated against measured Claude 5 family counts:
 * English prose runs about 3.9 characters per token, code 2.3, JSON with UUIDs
 * 1.7, and CJK or Hangul about 1 token per character including spaces.
 *   - CJK, kana, and Hangul characters count 1.1 tokens each (measured about
 *     1.0 to 1.03), and a space that follows one counts too.
 *   - Plain letters and spaces count 0.4 token each (2.5 characters per token).
 *   - Words containing a digit count 0.75 token per character and ASCII
 *     punctuation 0.6, so code, IDs, and JSON are not undercounted.
 * Prose is overestimated by design; the estimate must not run low.
 */
export function estimateTokens(text: string): number {
  let tokens = 0;
  let previousWide = false;
  let run = '';
  const flush = () => {
    if (!run) return;
    // A word with digits (IDs, hashes, versions) costs like punctuation, not prose.
    tokens += run.length * (/[0-9]/.test(run) ? 0.75 : 0.4);
    run = '';
  };
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x2e80) {
      flush();
      tokens += 1.1;
      previousWide = true;
      continue;
    }
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      run += char;
    } else {
      flush();
      if (previousWide && char === ' ') tokens += 1.1;
      else if (code > 0x20 && code < 0x7f) tokens += 0.6;
      else tokens += 0.4;
    }
    previousWide = false;
  }
  flush();
  return tokens === 0 ? 0 : Math.ceil(tokens - 1e-9);
}

export type ContextSection = 'card' | 'keyword' | 'semantic' | 'other';

export interface ContextBlockOptions {
  budgetTokens?: number;
  /** One memory may use at most this share of the budget in full form. */
  maxShare?: number;
  sources?: Map<string, ContextSection>;
  /** Suffix appended to an entry, e.g. a citation drift marker. */
  annotate?: (memory: Memory) => string;
  /** Core card directives, injected first and ahead of every memory. */
  card?: Array<{ prefix: string; text: string }>;
  /** The card may use at most this share of the budget. */
  cardShare?: number;
  /**
   * Selector choices. When set, only memories listed here are rendered, in the
   * order given by `memories`, and a 'summary' choice never upgrades to full.
   * A 'full' choice still downgrades to the summary when it does not fit.
   */
  forms?: Map<string, 'full' | 'summary'>;
}

export interface ContextBlock {
  text: string;
  tokens: number;
  /** Injected memory IDs, in rank order. */
  included: string[];
  /** Core card lines injected. */
  cardLines: number;
  /** Included as their summary because the full body did not fit. */
  summarized: string[];
  /** Ranked memories left out because even the summary did not fit. */
  omitted: string[];
  sectionTokens: Partial<Record<ContextSection, number>>;
}

/** Unwrap legacy bodies saved as a JSON message array (`[{"text": ...}]`). */
function injectableText(content: string): string {
  const trimmed = content.trim();
  if (trimmed.startsWith('[{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && typeof parsed[0]?.text === 'string') {
        return parsed.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n').trim();
      }
    } catch {
      // Not JSON after all; inject as written.
    }
  }
  return trimmed;
}

function indentBody(text: string): string {
  return text.trim().split('\n').map((line, index) => (index === 0 || !line.trim() ? line.trimEnd() : `  ${line}`)).join('\n');
}

/**
 * Assemble injected context within a token budget. Memories are taken in rank
 * order: the full body when it fits (and stays under `maxShare` of the
 * budget), otherwise the summary, otherwise the memory is omitted. Output is
 * grouped by type; nothing is cut mid-sentence.
 */
export function buildContextBlock(memories: Memory[], opts: ContextBlockOptions = {}): ContextBlock {
  const budget = opts.budgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS;
  const maxEntryTokens = Math.floor(budget * (opts.maxShare ?? 0.4));
  // Reserve the header and every possible type label up front so the final
  // text can never exceed the budget.
  let remaining = budget - estimateTokens(HEADER) - TYPE_ORDER.length * estimateTokens('\nPreferences:');
  const entries = new Map<string, string[]>();
  const included: string[] = [];
  const summarized: string[] = [];
  const omitted: string[] = [];
  const sectionTokens: Partial<Record<ContextSection, number>> = {};
  const cardEntries: string[] = [];
  if (opts.card?.length) remaining -= estimateTokens('\nCore:');
  let cardRemaining = Math.floor(budget * (opts.cardShare ?? 0.4));
  for (const line of opts.card ?? []) {
    const entry = `- ${line.prefix}: ${line.text}`;
    const cost = estimateTokens(entry) + 1;
    if (cost > remaining || cost > cardRemaining) break;
    cardRemaining -= cost;
    remaining -= cost;
    cardEntries.push(entry);
    sectionTokens.card = (sectionTokens.card ?? 0) + cost;
  }

  for (const memory of memories) {
    const chosen = opts.forms?.get(memory.id);
    if (opts.forms && !chosen) continue;
    const suffix = opts.annotate?.(memory) ?? '';
    const full = `- ${indentBody(injectableText(memory.content))}${suffix}`;
    const brief = `- ${memory.summary.trim()}${suffix}`;
    const fullTokens = estimateTokens(full) + 1;
    const briefTokens = estimateTokens(brief) + 1;
    let entry: string | undefined;
    let cost = 0;
    if (chosen !== 'summary' && fullTokens <= remaining && fullTokens <= maxEntryTokens) {
      entry = full;
      cost = fullTokens;
    } else if (memory.summary.trim() && briefTokens <= remaining) {
      entry = brief;
      cost = briefTokens;
      summarized.push(memory.id);
    }
    if (!entry) {
      omitted.push(memory.id);
      continue;
    }
    remaining -= cost;
    included.push(memory.id);
    const section = opts.sources?.get(memory.id) ?? 'other';
    sectionTokens[section] = (sectionTokens[section] ?? 0) + cost;
    const group = entries.get(memory.type) ?? [];
    group.push(entry);
    entries.set(memory.type, group);
  }

  const lines = [HEADER];
  if (cardEntries.length) lines.push('\nCore:', ...cardEntries);
  const types = [...TYPE_ORDER, ...[...entries.keys()].filter((type) => !TYPE_ORDER.includes(type))];
  for (const type of types) {
    const group = entries.get(type);
    if (!group?.length) continue;
    lines.push(`\n${TYPE_LABELS[type] ?? type}:`);
    lines.push(...group);
  }
  const text = lines.join('\n');
  return {
    text,
    tokens: estimateTokens(text),
    included,
    cardLines: cardEntries.length,
    summarized,
    omitted,
    sectionTokens,
  };
}
