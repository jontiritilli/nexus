import { appendFile, mkdir, readFile } from 'fs/promises';
import { join, dirname } from 'path';

export interface ProvenanceEvent {
  ts: string;
  memory_id: string;
  event:
    | 'created' | 'edited' | 'feedback' | 'reinforced' | 'merged' | 'derived' | 'moved'
    | 'superseded' | 'deleted' | 'pruned'
    /** A new independent source stated an existing fact again. Counts toward corroboration (D7). */
    | 'restated';
  source?: 'manual' | 'extract' | `backfill:${string}`;
  session_id?: string;
  /** Writer identity, `<harness>:<channel>`. */
  observer?: string;
  /** Lifecycle op that caused this event, when one did. */
  op_id?: string;
  fields?: string[];
  outcome?: 'helpful' | 'wrong' | 'stale';
  /** Stable identity of an extraction verdict, so a replayed plan applies it once. */
  feedback_id?: string;
  from?: number;
  to?: number;
  derived_from?: string[];
  related_memory_id?: string;
  evidence_refs?: string[];
  from_scope?: string;
  to_scope?: string;
}

function eventsPath(vaultPath: string): string {
  return join(vaultPath, '_provenance', 'events.jsonl');
}

function maintenanceEventsPath(vaultPath: string): string {
  return join(vaultPath, '_provenance', 'maintenance.jsonl');
}

export interface MaintenanceEvent {
  ts: string;
  task: 'prune';
  candidates: number;
  removed: number;
  conflicts: number;
}

export async function logEvent(vaultPath: string, event: ProvenanceEvent): Promise<void> {
  const path = eventsPath(vaultPath);
  await mkdir(dirname(path), { recursive: true });
  // Single JSON.stringify call keeps the line atomic and neutralises newlines
  // or control characters in string fields like session_id.
  await appendFile(path, JSON.stringify(event) + '\n', 'utf-8');
}

export async function readEvents(
  vaultPath: string,
  opts?: { memoryId?: string },
): Promise<ProvenanceEvent[]> {
  try {
    const raw = await readFile(eventsPath(vaultPath), 'utf-8');
    const events: ProvenanceEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as ProvenanceEvent;
        if (!opts?.memoryId || e.memory_id === opts.memoryId) events.push(e);
      } catch {
        // skip malformed lines
      }
    }
    // Sort ascending by ts — file order is not guaranteed to be chronological
    // once the backfill has run (it writes synthetic events in scan order).
    return events.sort((a, b) => a.ts.localeCompare(b.ts));
  } catch {
    return [];
  }
}

export async function logMaintenanceEvent(
  vaultPath: string,
  event: MaintenanceEvent,
): Promise<void> {
  const path = maintenanceEventsPath(vaultPath);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(event)}\n`, 'utf-8');
}

export async function readMaintenanceEvents(vaultPath: string): Promise<MaintenanceEvent[]> {
  try {
    const raw = await readFile(maintenanceEventsPath(vaultPath), 'utf-8');
    const events: MaintenanceEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as MaintenanceEvent;
        if (event.task === 'prune' && typeof event.ts === 'string') events.push(event);
      } catch {
        // Skip malformed operational records while preserving valid history.
      }
    }
    return events.sort((a, b) => a.ts.localeCompare(b.ts));
  } catch {
    return [];
  }
}

/** Minimal shape a memory needs to expose for backfilling a synthetic 'created' event. */
export interface BackfillableMemory {
  id: string;
  created?: string;
  source?: ProvenanceEvent['source'];
  session_id?: string;
}

/**
 * Emit synthetic 'created' events for memories that predate provenance tracking.
 * Idempotent: memories that already have a 'created' event are skipped.
 *
 * Cost: O(E + M) — one linear pass to index existing events into a Set, then one
 * O(1)-lookup pass over the M memories (E = events in the log).
 */
export async function backfillProvenance(
  vaultPath: string,
  memories: BackfillableMemory[],
  opts?: { dryRun?: boolean },
): Promise<{ written: ProvenanceEvent[]; skipped: number }> {
  const existing = await readEvents(vaultPath);
  const alreadyBackfilled = new Set(
    existing.filter((e) => e.event === 'created').map((e) => e.memory_id),
  );

  const written: ProvenanceEvent[] = [];
  let skipped = 0;
  for (const m of memories) {
    if (alreadyBackfilled.has(m.id)) {
      skipped++;
      continue;
    }
    const event: ProvenanceEvent = {
      ts: m.created || new Date().toISOString(),
      memory_id: m.id,
      event: 'created',
      ...(m.source ? { source: m.source } : {}),
      ...(m.session_id ? { session_id: m.session_id } : {}),
    };
    if (!opts?.dryRun) await logEvent(vaultPath, event);
    written.push(event);
  }
  return { written, skipped };
}

/** One line of the lifecycle journal. The last record for an op id is its current state. */
export interface LifecycleOpRecord {
  ts: string;
  op_id: string;
  action:
    | 'delete' | 'rollback' | 'purge' | 'tombstone_cleared'
    | 'create' | 'update' | 'merge' | 'supersede' | 'retract' | 'contest' | 'resolve' | 'flag';
  /**
   * `started` is written before any destructive step, so a crash leaves a visible trace.
   * `dropped` records a proposal that failed validation or went stale; `proposed` one
   * that was held back for review.
   */
  status: 'started' | 'applied' | 'abandoned' | 'rolled_back' | 'purged' | 'dropped' | 'proposed';
  memory_id?: string;
  /** Every memory the op touches, primary first. */
  memory_ids?: string[];
  /** Who proposed the op: user, extract, reflect, dream. */
  actor?: string;
  /** Claim-revision of each touched memory before and after the op. */
  before_revisions?: Record<string, string>;
  after_revisions?: Record<string, string>;
  /** For a merge: the delete ops that removed the siblings, and the op holding the primary's before-image. */
  delete_op_ids?: string[];
  primary_before_op?: string;
  /** For a merge: other memories whose `derived_from` was repointed, with their old lists. */
  reconciled_derived_from?: Record<string, string[]>;
  reason?: string;
  evidence_refs?: string[];
  scope?: string;
  claim_hash?: string;
  /** For `rollback` and `purge` records, the delete op they act on. */
  target_op_id?: string;
}

export function lifecycleJournalPath(vaultPath: string): string {
  return join(vaultPath, '_provenance', 'lifecycle.jsonl');
}

export async function logLifecycleOp(vaultPath: string, record: LifecycleOpRecord): Promise<void> {
  const path = lifecycleJournalPath(vaultPath);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, JSON.stringify(record) + '\n', 'utf-8');
}

/** Journal records in file order. Same-millisecond records keep their write order. */
export async function readLifecycleOps(
  vaultPath: string,
  opts?: { opId?: string },
): Promise<LifecycleOpRecord[]> {
  try {
    const raw = await readFile(lifecycleJournalPath(vaultPath), 'utf-8');
    const records: LifecycleOpRecord[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as LifecycleOpRecord;
        if (!opts?.opId || record.op_id === opts.opId) records.push(record);
      } catch {
        // skip malformed lines
      }
    }
    return records;
  } catch {
    return [];
  }
}

/** Current state of every op: the last journal record per op id. */
export async function currentLifecycleOps(vaultPath: string): Promise<Map<string, LifecycleOpRecord>> {
  const latest = new Map<string, LifecycleOpRecord>();
  for (const record of await readLifecycleOps(vaultPath)) latest.set(record.op_id, record);
  return latest;
}
