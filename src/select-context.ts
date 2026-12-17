import { getVaultPath, listMemories, searchMemories, type Memory } from './vault.js';
import { embed, searchSimilar } from './embeddings.js';
import {
  applyRelevanceFloor,
  mergeSemanticHits,
  relevanceFloorFromEnv,
  type ContextSection,
} from './context.js';

const SEMANTIC_MIN_SCORE = 0.5;
/**
 * With the model selector on, search recall matters more than precision: the
 * selector filters noise. Thresholds loosen, but the total offered stays capped
 * so the selector's input cost stays bounded.
 */
const RELAXED_SEMANTIC_MIN_SCORE = 0.3;
const RELAXED_FLOOR = { minScore: 3, relative: 0.15 };
/** Share of the candidate cap reserved for keyword matches when both signals compete. */
const KEYWORD_SHARE = 0.6;

export interface FilteredCandidate {
  id: string;
  summary: string;
  reason: string;
  details?: string;
}

export interface CandidateOptions {
  query: string;
  project: string | undefined;
  /** Cap on keyword results. Semantic search reads wider and filters by scope. */
  limit: number;
  semantic: boolean;
  /** Loosen search thresholds for the model selector and cap the total offered at `limit`. */
  relaxed?: boolean;
}

export interface CandidateSet {
  /** Eligible memories in rank order: keyword matches, then new semantic matches. */
  memories: Array<Memory & { score: number }>;
  /** Which signal first produced each memory. */
  sources: Map<string, ContextSection>;
  /** Keyword results before the relevance floor, for inspection. */
  keywordResults: Array<Memory & { score: number }>;
  /** Candidates dropped by a relevance rule, with the reason. */
  filtered: FilteredCandidate[];
  semanticRan: boolean;
  embedMs?: number;
  searchMs?: number;
}

/**
 * Gather automatic-visibility candidates from keyword and semantic search.
 * Both the `context` hook and `inspect-injection` call this, so inspection
 * always reflects what delivery considers. Each ID appears once.
 */
export async function gatherCandidates(opts: CandidateOptions): Promise<CandidateSet> {
  const memories: Array<Memory & { score: number }> = [];
  const sources = new Map<string, ContextSection>();
  const filtered: FilteredCandidate[] = [];
  const seen = new Set<string>();
  const result: CandidateSet = {
    memories,
    sources,
    keywordResults: [],
    filtered,
    semanticRan: false,
  };
  if (opts.query.length < 3) return result;

  const keywordResults = await searchMemories(opts.query, {
    limit: opts.limit,
    scopeProject: opts.project,
    visibility: 'automatic',
  });
  result.keywordResults = keywordResults;
  // The weak tail of keyword matches adds tokens, not relevance.
  const kept = new Set(applyRelevanceFloor(keywordResults, opts.relaxed ? RELAXED_FLOOR : relevanceFloorFromEnv()).map((m) => m.id));
  for (const memory of keywordResults) {
    if (!kept.has(memory.id)) {
      filtered.push({
        id: memory.id,
        summary: memory.summary,
        reason: 'relevance floor',
        details: `score ${memory.score.toFixed(1)} below threshold`,
      });
      continue;
    }
    memories.push(memory);
    seen.add(memory.id);
    sources.set(memory.id, 'keyword');
  }

  if (!opts.semantic) return result;
  const semanticMin = opts.relaxed ? RELAXED_SEMANTIC_MIN_SCORE : SEMANTIC_MIN_SCORE;

  const vaultPath = await getVaultPath();
  const scoped = await listMemories({ scopeProject: opts.project, visibility: 'automatic' });
  const embedStart = Date.now();
  const queryVec = await embed(opts.query);
  result.embedMs = Date.now() - embedStart;

  const searchStart = Date.now();
  // Search wider, then hydrate only IDs from the active scope. This avoids
  // leaking another project's vectors into injected context.
  const hits = await searchSimilar(vaultPath, queryVec, {
    limit: Math.max(opts.limit * 10, 50),
    scopeProject: opts.project,
    visibility: 'automatic',
  });
  result.searchMs = Date.now() - searchStart;

  const byId = new Map(scoped.map((memory) => [memory.id, memory]));
  const scores = new Map(hits.map((hit) => [hit.id, hit.score]));
  for (const hit of hits) {
    const memory = byId.get(hit.id);
    if (hit.score < semanticMin && memory && !seen.has(hit.id)) {
      filtered.push({
        id: hit.id,
        summary: memory.summary,
        reason: 'semantic score too low',
        details: `score ${hit.score.toFixed(3)} < ${semanticMin}`,
      });
    }
  }
  const semanticHits = mergeSemanticHits(hits, byId, seen, semanticMin, 'automatic');
  if (opts.relaxed && memories.length + semanticHits.length > opts.limit) {
    // Keep the total offered at the cap. Keyword matches keep at least their
    // share, and either side fills whatever the other leaves unused.
    const keywordKeep = Math.max(
      Math.min(memories.length, Math.ceil(opts.limit * KEYWORD_SHARE)),
      opts.limit - semanticHits.length,
    );
    for (const dropped of memories.splice(keywordKeep)) {
      sources.delete(dropped.id);
      filtered.push({ id: dropped.id, summary: dropped.summary, reason: 'candidate cap', details: `limit ${opts.limit}` });
    }
    for (const dropped of semanticHits.splice(opts.limit - memories.length)) {
      filtered.push({ id: dropped.id, summary: dropped.summary, reason: 'candidate cap', details: `limit ${opts.limit}` });
    }
  }
  for (const memory of semanticHits) {
    memories.push({ ...memory, score: scores.get(memory.id) ?? 0 });
    sources.set(memory.id, 'semantic');
  }
  result.semanticRan = true;
  return result;
}

/** Per-memory signal scores for the selector: keyword score or semantic score by source. */
export function signalsFor(set: Pick<CandidateSet, 'memories' | 'sources'>): Map<string, { keyword?: number; semantic?: number }> {
  const out = new Map<string, { keyword?: number; semantic?: number }>();
  for (const memory of set.memories) {
    out.set(memory.id, set.sources.get(memory.id) === 'semantic' ? { semantic: memory.score } : { keyword: memory.score });
  }
  return out;
}
