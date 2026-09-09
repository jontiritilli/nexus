import { isMemoryVisible, type MemoryVisibility } from './memory-schema.js';
import type { Memory } from './vault.js';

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
