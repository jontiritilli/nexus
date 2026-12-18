import { normalizeProjectId } from './project.js';

export const MEMORY_SCHEMA_VERSION = 2;

export const MEMORY_STATUSES = [
  'active',
  'superseded',
  'contested',
  'archived',
] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_SENSITIVITIES = [
  'normal',
  'personal',
  'confidential',
  'restricted',
] as const;
export type MemorySensitivity = (typeof MEMORY_SENSITIVITIES)[number];

export const MEMORY_INJECTION_POLICIES = [
  'automatic',
  'on_request',
] as const;
export type MemoryInjectionPolicy = (typeof MEMORY_INJECTION_POLICIES)[number];

/**
 * Retired policy value. It can still appear in old files, old audit plans and
 * stale index rows. Readers map it to `on_request`; writers reject it.
 */
export const LEGACY_NEVER = 'never';

/** Map the retired `never` value to `on_request`. Other values pass through. */
export function normalizeInjectionPolicy<T>(value: T): T | 'on_request' {
  return value === LEGACY_NEVER ? 'on_request' : value;
}

export type MemoryVisibility = 'automatic' | 'request' | 'human' | 'audit';

/**
 * How a memory was derived. `explicit`: stated directly. `deductive`: follows
 * from specific premises (`derived_from`). `inductive`: a generalization over
 * at least two source memories. Absent means unknown (legacy).
 */
const OBSERVER = /^[a-z0-9][a-z0-9._-]{0,40}:[a-z0-9][a-z0-9._-]{0,40}$/;

export function isObserver(value: unknown): value is string {
  return typeof value === 'string' && OBSERVER.test(value);
}

/** Map an MCP client name (clientInfo.name) to a stable harness label. */
export function harnessFromClientName(name: string | undefined): string {
  const normalized = (name ?? '').toLowerCase();
  if (normalized.includes('claude')) return 'claude-code';
  if (normalized.includes('codex')) return 'codex';
  const slug = normalized.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || 'unknown';
}

export const MEMORY_LEVELS = ['explicit', 'deductive', 'inductive'] as const;
export type MemoryLevel = (typeof MEMORY_LEVELS)[number];
export const MAX_CONTESTED_REASON = 500;
export const MIN_INDUCTIVE_SOURCES = 2;

export function isMemoryLevel(value: unknown): value is MemoryLevel {
  return typeof value === 'string' && (MEMORY_LEVELS as readonly string[]).includes(value);
}

/**
 * Confidence ceiling for a generalization: two sources support 0.7, each
 * further source adds 0.1, up to 0.9. A pattern seen twice is not a certainty.
 */
export function inductiveConfidenceCap(sourceCount: number): number {
  return Math.min(0.9, 0.5 + 0.1 * Math.max(MIN_INDUCTIVE_SOURCES, sourceCount));
}

/**
 * A pointer from a memory to the code it describes. `file` is relative to the
 * memory's project repository root, or absolute (`~/` allowed) for memories
 * without a project.
 */
export interface MemoryCitation {
  file: string;
  line_start?: number;
  line_end?: number;
  symbol?: string;
  commit?: string;
}

export const MAX_MEMORY_CITATIONS = 5;

function positiveLine(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** Normalize untrusted citation input, dropping malformed entries and duplicates. */
export function cleanCitations(value: unknown): MemoryCitation[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const citations: MemoryCitation[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const file = typeof entry.file === 'string' ? entry.file.trim() : '';
    if (!file || file.includes('\0') || file.split(/[\\/]/).includes('..')) continue;
    const lineStart = positiveLine(entry.line_start);
    const lineEnd = positiveLine(entry.line_end);
    const symbol = typeof entry.symbol === 'string' && entry.symbol.trim() ? entry.symbol.trim() : undefined;
    const commit = typeof entry.commit === 'string' && /^[0-9a-f]{7,40}$/i.test(entry.commit.trim())
      ? entry.commit.trim()
      : undefined;
    const citation: MemoryCitation = {
      file,
      ...(lineStart ? { line_start: lineStart } : {}),
      ...(lineEnd && (!lineStart || lineEnd >= lineStart) ? { line_end: lineEnd } : {}),
      ...(symbol ? { symbol } : {}),
      ...(commit ? { commit } : {}),
    };
    const key = JSON.stringify(citation);
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push(citation);
    if (citations.length >= MAX_MEMORY_CITATIONS) break;
  }
  return citations;
}

export interface ResolvedMemorySchema {
  schema_version: number;
  canonical_project_id: string;
  summary: string;
  status: MemoryStatus;
  supersedes: string[];
  observed_at: string;
  valid_from?: string;
  expires_at?: string;
  evidence_refs: string[];
  /** Present only when the memory cites code. */
  citations?: MemoryCitation[];
  /**
   * Last time the memory was confirmed useful (helpful feedback or passing
   * citations). Absent on legacy memories, which age from their last access.
   */
  last_validated?: string;
  level?: MemoryLevel;
  /**
   * Why the memory is contested. Recorded when status becomes `contested`.
   * Absent on legacy contested records, which is valid, not an error.
   */
  contested_reason?: string;
  /** Writer that created the memory, as `<harness>:<channel>` (e.g. `codex:extract`). */
  observer?: string;
  /** Writer of the most recent update, same format. */
  updated_by?: string;
  sensitivity: MemorySensitivity;
  injection_policy: MemoryInjectionPolicy;
}

export type MemoryLifecycleView = ResolvedMemorySchema;

function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
  invalidFallback = fallback,
): T {
  if (value === undefined || value === null || value === '') return fallback;
  return typeof value === 'string' && allowed.includes(value as T)
    ? value as T
    : invalidFallback;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean),
  )];
}

function optionalString(value: unknown): string | undefined {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function deriveMemorySummary(content: string, maxLength = 240): string {
  const firstMeaningfulLine = content
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) ?? '';
  return firstMeaningfulLine.replace(/^#+\s*/, '').slice(0, maxLength);
}

export function defaultInjectionPolicy(
  sensitivity: MemorySensitivity,
): MemoryInjectionPolicy {
  if (sensitivity === 'normal') return 'automatic';
  return 'on_request';
}

/**
 * Resolve both v1 and v2 frontmatter into one in-memory representation.
 * Defaults are deliberately non-writing: reading an old memory never migrates
 * or reformats the Markdown file.
 */
export function resolveMemorySchema(
  data: Record<string, unknown>,
  context: { content: string; project: string; created: string },
): ResolvedMemorySchema {
  const schemaVersion =
    typeof data.schema_version === 'number' &&
    Number.isInteger(data.schema_version) &&
    data.schema_version >= 1
      ? data.schema_version
      : 1;
  const sensitivity = enumValue(
    data.sensitivity,
    MEMORY_SENSITIVITIES,
    'normal',
    'restricted',
  );
  const explicitSummary = optionalString(data.summary);
  const canonicalProject = optionalString(data.canonical_project_id);
  const observedAt = optionalString(data.observed_at);
  const validFrom = optionalString(data.valid_from);
  const expiresAt = optionalString(data.expires_at);
  const citations = cleanCitations(data.citations);
  const lastValidated = optionalString(data.last_validated);
  const status = enumValue(data.status, MEMORY_STATUSES, 'active', 'contested');
  const contestedReason = optionalString(data.contested_reason)?.slice(0, MAX_CONTESTED_REASON);

  return {
    schema_version: schemaVersion,
    canonical_project_id: normalizeProjectId(canonicalProject ?? context.project),
    summary: explicitSummary ?? deriveMemorySummary(context.content),
    status,
    supersedes: stringArray(data.supersedes),
    observed_at: observedAt ?? context.created,
    ...(validFrom ? { valid_from: validFrom } : {}),
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    evidence_refs: stringArray(data.evidence_refs),
    ...(citations.length ? { citations } : {}),
    ...(lastValidated && Number.isFinite(Date.parse(lastValidated)) ? { last_validated: lastValidated } : {}),
    ...(isMemoryLevel(data.level) ? { level: data.level } : {}),
    // A reason only means something while the record is contested.
    ...(status === 'contested' && contestedReason ? { contested_reason: contestedReason } : {}),
    ...(isObserver(data.observer) ? { observer: data.observer } : {}),
    ...(isObserver(data.updated_by) ? { updated_by: data.updated_by } : {}),
    sensitivity,
    injection_policy: enumValue(
      normalizeInjectionPolicy(data.injection_policy),
      MEMORY_INJECTION_POLICIES,
      defaultInjectionPolicy(sensitivity),
      'on_request',
    ),
  };
}

function isEffectiveAt(memory: MemoryLifecycleView, nowMs: number): boolean {
  if (memory.status !== 'active') return false;
  if (memory.valid_from) {
    const validFrom = Date.parse(memory.valid_from);
    if (!Number.isFinite(validFrom) || validFrom > nowMs) return false;
  }
  if (memory.expires_at) {
    const expiresAt = Date.parse(memory.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return false;
  }
  return true;
}

export function isMemoryVisible(
  memory: MemoryLifecycleView,
  visibility: MemoryVisibility = 'request',
  nowMs = Date.now(),
): boolean {
  if (visibility === 'audit') return true;
  if (!isEffectiveAt(memory, nowMs)) return false;
  if (visibility === 'human') return true;
  if (visibility === 'automatic') return memory.injection_policy === 'automatic';
  return memory.injection_policy === 'automatic' || memory.injection_policy === 'on_request';
}

const SENSITIVITY_RANK: Record<MemorySensitivity, number> = {
  normal: 0,
  personal: 1,
  confidential: 2,
  restricted: 3,
};

const INJECTION_POLICY_RANK: Record<MemoryInjectionPolicy, number> = {
  automatic: 0,
  on_request: 1,
};

export function isSensitivityRelaxation(
  current: MemorySensitivity,
  next: MemorySensitivity,
): boolean {
  return SENSITIVITY_RANK[next] < SENSITIVITY_RANK[current];
}

export function isInjectionPolicyRelaxation(
  current: MemoryInjectionPolicy,
  next: MemoryInjectionPolicy,
): boolean {
  return INJECTION_POLICY_RANK[next] < INJECTION_POLICY_RANK[current];
}

export function isMemoryStatus(value: unknown): value is MemoryStatus {
  return typeof value === 'string' && MEMORY_STATUSES.includes(value as MemoryStatus);
}

export function isMemorySensitivity(value: unknown): value is MemorySensitivity {
  return typeof value === 'string' && MEMORY_SENSITIVITIES.includes(value as MemorySensitivity);
}

export function isMemoryInjectionPolicy(value: unknown): value is MemoryInjectionPolicy {
  return typeof value === 'string' && MEMORY_INJECTION_POLICIES.includes(value as MemoryInjectionPolicy);
}
