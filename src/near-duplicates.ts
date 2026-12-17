import { embed, memoryEmbedText, searchSimilar } from './embeddings.js';
import { isMemoryVisible } from './memory-schema.js';
import { sameProject } from './project.js';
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
      // Leave room for hits that have changed scope or status since indexing.
      limit: limit * 2,
      scopeProject,
      visibility: 'request',
    });
    const matches: NearDuplicate[] = [];
    for (const hit of hits) {
      if (hit.score < NEAR_DUPLICATE_THRESHOLD) break;
      const memory = await resolved.getMemory(hit.id);
      if (!memory || !isMemoryVisible(memory, 'request')) continue;
      if (memory.tier === 'project') {
        const project = memory.canonical_project_id || memory.project;
        if (!scopeProject || !sameProject(project, scopeProject)) continue;
      }
      matches.push({ memory, score: hit.score });
      if (matches.length >= limit) break;
    }
    return matches;
  } catch {
    return [];
  }
}
