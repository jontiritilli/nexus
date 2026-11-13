import { isMemoryVisible, type MemoryVisibility } from './memory-schema.js';
import type { Memory } from './vault.js';
import type { CitationCheck } from './citations.js';

/**
 * Merges vector-similarity hits into the results set.
 * Iterates hits in order (highest similarity first), skipping:
 *   - ids already in `seen` (keyword results or high-weight pool)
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
