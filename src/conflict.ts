/**
 * Conflict resolution for N7 (decisions D4 and D6). Pure functions: no vault
 * access, no clock. The caller decides that two records make competing claims
 * about the same subject; this module decides who wins, or that nobody does.
 */
import type { MemoryLevel } from './memory-schema.js';

/** The fields of a memory that conflict resolution reads. */
export interface ConflictRecord {
  id: string;
  tier: 'global' | 'project';
  /** Project id for project-scope records, empty for global. */
  project: string;
  level?: MemoryLevel;
  /** Writer that created the record, `<harness>:<channel>`. */
  observer?: string;
  /** Writer of the most recent update, same format. */
  updated_by?: string;
  /** Legacy provenance marker, used only when `observer` is absent. */
  source?: 'manual' | 'extract' | `backfill:${string}`;
  valid_from?: string;
  observed_at: string;
}

/**
 * Trust ranks, highest first (D4). `unknown` is a legacy record with no
 * recorded writer and no level. It ranks below `inductive`: nothing is known
 * to back it, so it never beats a record with a recorded basis.
 */
export const TRUST_RANKS = ['user', 'explicit', 'deductive', 'inductive', 'unknown'] as const;
export type TrustRank = (typeof TRUST_RANKS)[number];

/** Channels that mean a person (or their client) wrote the record directly. */
const USER_CHANNELS = new Set(['mcp', 'cli']);

function channelOf(observer: string | undefined): string | undefined {
  return observer?.split(':')[1];
}

export function trustRank(record: ConflictRecord): TrustRank {
  const channels = [channelOf(record.observer), channelOf(record.updated_by)];
  if (channels.some((c) => c !== undefined && USER_CHANNELS.has(c))) return 'user';
  // Legacy files have no observer. `source: manual` was a direct write.
  if (!record.observer && record.source === 'manual') return 'user';
  return record.level ?? 'unknown';
}

export type ConflictStep = 'trust' | 'valid_from' | 'observed_at';

export type ConflictResolution =
  /** Different projects: they never meet, so there is nothing to resolve. */
  | { outcome: 'no_conflict'; reason: string }
  /** Project record overrides a global one inside that project. Neither is contested. */
  | { outcome: 'scope_override'; winner: string; loser: string; reason: string }
  | { outcome: 'winner'; winner: string; loser: string; step: ConflictStep; reason: string }
  /** D6: no rule picks a winner. Both records become `contested` with `reason`. */
  | { outcome: 'contested'; ids: [string, string]; reason: string };

function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function compareTimes(
  a: number | undefined,
  b: number | undefined,
): 'a' | 'b' | 'tie' | 'incomparable' {
  if (a === undefined || b === undefined) return 'incomparable';
  if (a === b) return 'tie';
  return a > b ? 'a' : 'b';
}

/**
 * Resolve a conflict between two records that make competing claims about the
 * same subject. Order of rules:
 *  1. Scope: a project record never conflicts with a global one and overrides
 *     it inside that project. Records of two different projects never meet.
 *  2. Trust rank (user, explicit, deductive, inductive, unknown).
 *  3. Within a rank, the later `valid_from` (when both have one).
 *  4. Then the later `observed_at`.
 *  5. Otherwise both are contested, with the reason recorded.
 */
export function resolveConflict(a: ConflictRecord, b: ConflictRecord): ConflictResolution {
  if (a.id === b.id) return { outcome: 'no_conflict', reason: 'same record' };

  if (a.tier !== b.tier) {
    const project = a.tier === 'project' ? a : b;
    const global = project === a ? b : a;
    return {
      outcome: 'scope_override',
      winner: project.id,
      loser: global.id,
      reason: `project record overrides the global record inside project ${project.project || '(unnamed)'}`,
    };
  }
  if (a.tier === 'project' && a.project !== b.project) {
    return { outcome: 'no_conflict', reason: 'records belong to different projects' };
  }

  const rankA = TRUST_RANKS.indexOf(trustRank(a));
  const rankB = TRUST_RANKS.indexOf(trustRank(b));
  if (rankA !== rankB) {
    const [winner, loser] = rankA < rankB ? [a, b] : [b, a];
    return {
      outcome: 'winner',
      winner: winner.id,
      loser: loser.id,
      step: 'trust',
      reason: `${trustRank(winner)} outranks ${trustRank(loser)}`,
    };
  }

  const rank = trustRank(a);
  const byValidFrom = compareTimes(parseTime(a.valid_from), parseTime(b.valid_from));
  if (byValidFrom === 'a' || byValidFrom === 'b') {
    const [winner, loser] = byValidFrom === 'a' ? [a, b] : [b, a];
    return {
      outcome: 'winner',
      winner: winner.id,
      loser: loser.id,
      step: 'valid_from',
      reason: `same rank (${rank}); later valid_from wins`,
    };
  }

  const byObserved = compareTimes(parseTime(a.observed_at), parseTime(b.observed_at));
  if (byObserved === 'a' || byObserved === 'b') {
    const [winner, loser] = byObserved === 'a' ? [a, b] : [b, a];
    return {
      outcome: 'winner',
      winner: winner.id,
      loser: loser.id,
      step: 'observed_at',
      reason: `same rank (${rank}) and ${byValidFrom === 'tie' ? 'same valid_from' : 'no comparable valid_from'}; later observed_at wins`,
    };
  }

  return {
    outcome: 'contested',
    ids: [a.id, b.id],
    reason: `same trust rank (${rank}) with no usable date difference (valid_from ${byValidFrom}, observed_at ${byObserved})`,
  };
}

/** What new information arrived for a contested record. */
export type NewEvidence =
  /** A newer record on the same subject. */
  | { kind: 'record'; record: ConflictRecord }
  /** A direct statement about the contested record itself. */
  | { kind: 'statement'; stance: 'confirm' | 'retract'; by: 'user' | 'model' };

export type Reevaluation =
  | { action: 'resolve'; winner: string | null; loser: string | null; reason: string }
  | { action: 'keep_contested'; reason: string };

/**
 * Re-evaluate a contested record against new evidence (D6). Returns `resolve`
 * only when the evidence is decisive; otherwise the record stays contested.
 * D1: a model alone never resolves by retraction, and `winner: null` for a
 * user retraction means the record is retracted, not that another one won.
 */
export function reevaluateContested(
  contested: ConflictRecord,
  evidence: NewEvidence,
): Reevaluation {
  if (evidence.kind === 'statement') {
    if (evidence.by !== 'user') {
      return { action: 'keep_contested', reason: 'a model statement alone cannot resolve a contested record' };
    }
    return evidence.stance === 'confirm'
      ? { action: 'resolve', winner: contested.id, loser: null, reason: 'user confirmed the record' }
      : { action: 'resolve', winner: null, loser: contested.id, reason: 'user retracted the record' };
  }

  const other = evidence.record;
  if (other.id === contested.id) {
    return { action: 'keep_contested', reason: 'evidence is the contested record itself' };
  }
  const otherObserved = parseTime(other.observed_at);
  const contestedObserved = parseTime(contested.observed_at);
  if (otherObserved === undefined || contestedObserved === undefined || otherObserved <= contestedObserved) {
    return { action: 'keep_contested', reason: 'the record is not newer than the contested one' };
  }

  const result = resolveConflict(contested, other);
  switch (result.outcome) {
    case 'winner':
    case 'scope_override':
      return { action: 'resolve', winner: result.winner, loser: result.loser, reason: result.reason };
    case 'no_conflict':
      return { action: 'keep_contested', reason: `not the same subject scope: ${result.reason}` };
    case 'contested':
      return { action: 'keep_contested', reason: result.reason };
  }
}
