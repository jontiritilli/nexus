import { embed } from './embeddings.js';
import { searchSimilar } from './embeddings.js';
import { listEpisodes, type Episode } from './episodes.js';
import { isMemoryVisible } from './memory-schema.js';
import { sameProject } from './project.js';
import { fingerprintVault } from './audit-plan.js';
import { readAllMemories, type Memory } from './vault.js';

export interface HistoricalRetrievalMiss {
  episode_id: string;
  expected_memory_ids: string[];
  retrieved_memory_ids: string[];
}

export interface HistoricalRetrievalVerification {
  generated_at: string;
  vault_fingerprint: string;
  top_k: number;
  episode_limit: number;
  episodes_scanned: number;
  episodes_evaluated: number;
  episodes_with_hit: number;
  eligible_links: number;
  recalled_links: number;
  broken_links: number;
  episode_hit_rate: number | null;
  linked_memory_recall: number | null;
  misses: HistoricalRetrievalMiss[];
}

export interface HistoricalRetrievalOptions {
  topK?: number;
  episodeLimit?: number;
  nowMs?: number;
  generatedAt?: string;
  embedder?: (text: string) => Promise<number[]>;
  searcher?: typeof searchSimilar;
  memories?: Memory[];
  episodes?: Episode[];
}

function inEpisodeScope(memory: Memory, episode: Episode): boolean {
  if (memory.tier === 'global') return true;
  return !!episode.project && sameProject(
    memory.canonical_project_id || memory.project,
    episode.project,
  );
}

/**
 * Measure whether memories explicitly linked from historical episodes remain
 * discoverable from those episodes' title and summary. This is read-only and
 * reports misses instead of mutating memories or silently lowering the bar.
 */
export async function verifyHistoricalRetrieval(
  vaultPath: string,
  options: HistoricalRetrievalOptions = {},
): Promise<HistoricalRetrievalVerification> {
  const topK = Math.max(1, Math.min(100, Math.floor(options.topK ?? 10)));
  const episodeLimit = Math.max(1, Math.min(10_000, Math.floor(options.episodeLimit ?? 100)));
  const nowMs = options.nowMs ?? Date.now();
  const before = await fingerprintVault(vaultPath);
  const memories = options.memories ?? await readAllMemories(vaultPath);
  const episodes = (options.episodes ?? await listEpisodes({ limit: episodeLimit })).slice(0, episodeLimit);
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const misses: HistoricalRetrievalMiss[] = [];
  let episodesEvaluated = 0;
  let episodesWithHit = 0;
  let eligibleLinks = 0;
  let recalledLinks = 0;
  let brokenLinks = 0;

  for (const episode of episodes) {
    const rawMemoryIds: unknown = episode.memoryIds;
    const linkedIds = [...new Set(
      (Array.isArray(rawMemoryIds) ? rawMemoryIds : [])
        .filter((id): id is string => typeof id === 'string' && !!id),
    )];
    brokenLinks += linkedIds.filter((id) => !byId.has(id)).length;
    const expectedIds = linkedIds.filter((id) => {
      const memory = byId.get(id);
      return !!memory && inEpisodeScope(memory, episode) && isMemoryVisible(memory, 'request', nowMs);
    });
    if (!expectedIds.length) continue;

    episodesEvaluated++;
    eligibleLinks += expectedIds.length;
    const query = `${episode.title}\n${episode.summary}`.trim();
    const queryVector = await (options.embedder ?? embed)(query);
    const candidates = await (options.searcher ?? searchSimilar)(vaultPath, queryVector, {
      limit: Math.min(400, topK * 4),
      scopeProject: episode.project,
      visibility: 'request',
      nowMs,
    });
    const retrievedIds = candidates
      .map((candidate) => candidate.id)
      .filter((id) => {
        const memory = byId.get(id);
        return !!memory && inEpisodeScope(memory, episode) && isMemoryVisible(memory, 'request', nowMs);
      })
      .slice(0, topK);
    const retrieved = new Set(retrievedIds);
    const hits = expectedIds.filter((id) => retrieved.has(id));
    recalledLinks += hits.length;
    if (hits.length) episodesWithHit++;
    else if (misses.length < 20) {
      misses.push({
        episode_id: episode.id,
        expected_memory_ids: expectedIds,
        retrieved_memory_ids: retrievedIds,
      });
    }
  }

  const after = await fingerprintVault(vaultPath);
  if (after.fingerprint !== before.fingerprint) {
    throw new Error('Historical retrieval verification changed the vault.');
  }
  return {
    generated_at: options.generatedAt ?? new Date().toISOString(),
    vault_fingerprint: after.fingerprint,
    top_k: topK,
    episode_limit: episodeLimit,
    episodes_scanned: episodes.length,
    episodes_evaluated: episodesEvaluated,
    episodes_with_hit: episodesWithHit,
    eligible_links: eligibleLinks,
    recalled_links: recalledLinks,
    broken_links: brokenLinks,
    episode_hit_rate: episodesEvaluated ? episodesWithHit / episodesEvaluated : null,
    linked_memory_recall: eligibleLinks ? recalledLinks / eligibleLinks : null,
    misses,
  };
}
