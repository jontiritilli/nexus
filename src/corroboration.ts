import { readEvents, type ProvenanceEvent } from './provenance.js';

/**
 * Corroboration is derived from provenance, never stored (N7 D7). A record is
 * corroborated by each distinct independent source that stated it: a distinct
 * `session_id`, or, when an event carries no session, a distinct harness.
 */

/** Confidence added for each independent source beyond the first. */
export const CORROBORATION_STEP = 0.1;

/** Cap on extra sources that count, so the bonus stays bounded. */
export const CORROBORATION_MAX_EXTRA_SOURCES = 2;

/**
 * Events in which a source states or restates the fact. Retrieval and repeat
 * injection (`reinforced`), feedback, moves, prunes, and deletes never count.
 */
const SOURCE_EVENTS: ReadonlySet<ProvenanceEvent['event']> = new Set([
  'created',
  'edited',
  'merged',
  'derived',
  // A repeat statement of an existing fact from another session (N7 lifecycle).
  'restated',
]);

type CorroborationEvent = ProvenanceEvent & { harness?: string; observer?: string };

function harnessOf(event: CorroborationEvent): string | undefined {
  if (typeof event.harness === 'string' && event.harness) return event.harness;
  if (typeof event.observer === 'string' && event.observer) {
    return event.observer.split(':')[0] || undefined;
  }
  return undefined;
}

/** Identity of the independent source behind an event, or null if it has none. */
export function sourceKey(event: CorroborationEvent): string | null {
  if (typeof event.session_id === 'string' && event.session_id) return `session:${event.session_id}`;
  const harness = harnessOf(event);
  return harness ? `harness:${harness}` : null;
}

/** Distinct independent source count per memory id. Memories with none are absent. */
export function corroborationCounts(events: readonly ProvenanceEvent[]): Map<string, number> {
  const sources = new Map<string, Set<string>>();
  for (const event of events) {
    if (!SOURCE_EVENTS.has(event.event)) continue;
    const key = sourceKey(event);
    if (key === null) continue;
    let set = sources.get(event.memory_id);
    if (!set) sources.set(event.memory_id, (set = new Set()));
    set.add(key);
  }
  const counts = new Map<string, number>();
  for (const [id, set] of sources) counts.set(id, set.size);
  return counts;
}

/** Fixed confidence step for a source count: zero for one source or fewer. */
export function corroborationBonus(sourceCount: number | undefined): number {
  const extra = Math.max(0, (sourceCount ?? 0) - 1);
  return Math.min(extra, CORROBORATION_MAX_EXTRA_SOURCES) * CORROBORATION_STEP;
}

export async function readCorroborationCounts(vaultPath: string): Promise<Map<string, number>> {
  return corroborationCounts(await readEvents(vaultPath));
}
