/**
 * Shared contract for N3 context selection. Three modules build against this
 * file in parallel: the selector (src/context-selector.ts), the delivery
 * wiring and selection log (src/selection-log.ts, `context` command), and
 * inspection replay (`inspect-injection`). Change it only with the advisor.
 */
import type { ContextSection } from './context.js';

/** How much of a memory to render. Omission is expressed by leaving it out of the picks. */
export type SelectionForm = 'full' | 'summary';

/** One eligible memory offered to the selector. Never includes a body. */
export interface SelectorCandidate {
  id: string;
  type: string;
  summary: string;
  /** Signals that produced this candidate. Keyword and semantic can both be present. */
  signals: { keyword?: number; semantic?: number };
  /** Which source first produced it. */
  source: ContextSection;
  /** Estimated tokens of the rendered line, including any citation annotation. */
  fullTokens: number;
  summaryTokens: number;
  /** Stable hash of content, summary, and type, so replay can detect edits. */
  revision: string;
}

export interface SelectionRequest {
  query: string;
  /** Tokens left for memories after header, labels, and standing card lines. */
  allowanceTokens: number;
  candidates: SelectorCandidate[];
}

export interface SelectionPick {
  id: string;
  form: SelectionForm;
}

/**
 * A selection provider returns picks in priority order. An empty array is a
 * valid answer ("nothing is worth injecting"). It returns null when the answer
 * is unusable (provider failure, timeout, malformed output), which triggers the
 * local fallback. It never throws.
 */
export interface SelectionOutcome {
  picks: SelectionPick[] | null;
  /** Why picks is null, for the log. No query text or secrets. */
  failureReason?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs: number;
}
export type SelectionProvider = (request: SelectionRequest) => Promise<SelectionOutcome>;

/** Result of validating and fitting picks into the allowance. */
export interface FittedSelection {
  /** Validated picks that survived, in priority order, after downgrades. */
  picks: SelectionPick[];
  /** Offered IDs that were not delivered, with why. */
  dropped: Array<{ id: string; reason: 'not-picked' | 'unknown-id' | 'duplicate' | 'ineligible' | 'over-budget' }>;
  /** Picks changed from full to summary to fit. */
  downgraded: string[];
}

export type SelectionMode = 'llm' | 'local';

/** One delivered selection, persisted so inspection can replay it. */
export interface SelectionRecord {
  /** Unique ID shown by inspection and accepted by `--replay`. */
  selectionId: string;
  ts: string;
  sessionId?: string;
  project?: string;
  query: string;
  budgetTokens: number;
  semantic: boolean;
  mode: SelectionMode;
  /** Set when mode is local because the provider was unusable, or selector was off. */
  fallbackReason?: string;
  model?: string;
  /** What the selector was offered, with revisions at selection time. */
  offered: Array<{ id: string; revision: string; signals: { keyword?: number; semantic?: number } }>;
  /** Raw picks the provider returned (before validation), when mode is llm. */
  rawPicks?: SelectionPick[];
  /** What was rendered and delivered. */
  delivered: Array<{ id: string; form: SelectionForm; tokens: number }>;
  dropped: FittedSelection['dropped'];
  /** IDs this session already held and were skipped as repeats. */
  repeatsSkipped: string[];
  /** Delivered again this turn because the memory was edited since the session got it. */
  refreshed?: string[];
  /** Delivered in full this turn after an earlier summary. */
  upgraded?: string[];
  tokens: number;
  /** budgetTokens minus delivered tokens (estimated). */
  unusedTokens: number;
  estimated: true;
  selectorInputTokens?: number;
  selectorOutputTokens?: number;
  selectorLatencyMs?: number;
  rewriteStatements?: number;
  rewriteInputTokens?: number;
  rewriteOutputTokens?: number;
  rewriteLatencyMs?: number;
  rewriteFailure?: string;
}

/** Environment switch. `llm` enables the model selector. Anything else keeps local ranking. */
export const SELECTOR_ENV = 'NEXUS_CONTEXT_SELECTOR';
export const SELECTOR_TIMEOUT_MS = 3000;
/** Candidates offered to the selector. Bounds search work, not output: the budget bounds output. */
export const SELECTOR_CANDIDATE_LIMIT = 20;

/** Input to the one function both delivery and inspection use to choose and render. */
export interface RunSelectionInput {
  query: string;
  /** Eligible, citation-filtered, session-fresh memories in local rank order. */
  memories: import('./vault.js').Memory[];
  signals: Map<string, { keyword?: number; semantic?: number }>;
  sources: Map<string, ContextSection>;
  annotate?: (memory: import('./vault.js').Memory) => string;
  card?: Array<{ prefix: string; text: string }>;
  budgetTokens: number;
  /** True when NEXUS_CONTEXT_SELECTOR=llm. False runs local ranking only. */
  enabled: boolean;
  /** Test seam. Defaults to the Claude haiku provider. */
  provider?: SelectionProvider;
}

export interface RunSelectionResult {
  block: import('./context.js').ContextBlock;
  mode: SelectionMode;
  fallbackReason?: string;
  offered: SelectorCandidate[];
  rawPicks?: SelectionPick[];
  fitted: FittedSelection;
  outcome?: SelectionOutcome;
}
// Implemented by src/context-selector.ts:
//   export async function runSelection(input: RunSelectionInput): Promise<RunSelectionResult>
//   export function revisionOf(memory: Memory): string
// Implemented by src/selection-log.ts:
//   export async function appendSelection(record: SelectionRecord, opts?: { path?: string }): Promise<void>
//   export async function readSelection(selectionId: string, opts?: { path?: string }): Promise<SelectionRecord | undefined>
//   export async function listSelections(limit?: number, opts?: { path?: string }): Promise<SelectionRecord[]>
//   export function newSelectionId(): string
// Implemented by src/selection-replay.ts:
//   export async function replaySelection(record: SelectionRecord, opts: {...}): Promise<ReplayResult>
