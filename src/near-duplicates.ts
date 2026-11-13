import { embed, memoryEmbedText, searchSimilar } from './embeddings.js';
import { getMemory, getVaultPath, type Memory } from './vault.js';

/** Same bar extraction uses to collapse a new memory into an existing one. */
export const NEAR_DUPLICATE_THRESHOLD = 0.9;

export interface NearDuplicate {
  memory: Memory;
  score: number;
}

export interface NearDuplicateDeps {
  embed: typeof embed;
  searchSimilar: typeof searchSimilar;
  getMemory: typeof getMemory;
  getVaultPath: typeof getVaultPath;
}

const DEFAULT_DEPS: NearDuplicateDeps = { embed, searchSimilar, getMemory, getVaultPath };

/**
 * Existing memories in the same scope that a new memory would nearly repeat.
 * The vector index is optional: when it is missing or fails, report none
 * rather than blocking the save.
 */
export async function findNearDuplicates(
  candidate: { content: string; tags?: string[] },
  scopeProject: string,
  deps: Partial<NearDuplicateDeps> = {},
  limit = 3,
): Promise<NearDuplicate[]> {
  const resolved = { ...DEFAULT_DEPS, ...deps };
  try {
    const vector = await resolved.embed(memoryEmbedText({ content: candidate.content, tags: candidate.tags ?? [] }));
    const hits = await resolved.searchSimilar(await resolved.getVaultPath(), vector, {
      limit,
      scopeProject,
      visibility: 'request',
    });
    const matches: NearDuplicate[] = [];
    for (const hit of hits) {
      if (hit.score < NEAR_DUPLICATE_THRESHOLD) continue;
      const memory = await resolved.getMemory(hit.id);
      if (memory) matches.push({ memory, score: hit.score });
    }
    return matches;
  } catch {
    return [];
  }
}
