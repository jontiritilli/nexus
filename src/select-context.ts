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
/**
 * No local model separates paraphrased matches from noise by score, but the
 * right record ranks near the top. In selector mode the best few semantic hits
 * are offered even below the cutoff, above a hard floor, and the selector decides.
 */
const RESCUE_SLOTS = 3;
const RESCUE_MIN_SCORE = 0.1;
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
  /**
   * Memory-style restatements of the query, or a promise of them. Each is
   * searched semantically and a memory keeps its best score across all of them.
   * Bridges paraphrases that embedding distance alone misses. Leave undefined
   * when no rewrite ran or it failed: rescue slots then cover for it. An empty
   * list means the rewrite ran and found nothing worth searching for.
   */
  expansions?: string[] | Promise<string[] | undefined>;
}

export interface CandidateSet {
  /** Eligible memories in rank order: keyword matches, then new semantic matches. */
  memories: Array<Memory & { score: number }>;
  /** Which signal first produced each memory. */
  sources: Map<string, ContextSection>;
  /** Eligible semantic scores, including records also found by keyword. */
  semanticScores: Map<string, number>;
  /** Keyword results before the relevance floor, for inspection. */
  keywordResults: Array<Memory & { score: number }>;
  /** Candidates dropped by a relevance rule, with the reason. */
  filtered: FilteredCandidate[];
  semanticRan: boolean;
  /** Restatements searched alongside the query. */
  expansionsUsed?: number;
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
  const result: CandidateSet = {
    memories,
    sources,
    semanticScores: new Map(),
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
  const floor = opts.relaxed ? RELAXED_FLOOR : relevanceFloorFromEnv();
  const keywordIds = new Set(applyRelevanceFloor(keywordResults, floor).map(m => m.id));
  for (const memory of keywordResults) {
    if (!keywordIds.has(memory.id)) {
      filtered.push({
        id: memory.id,
        summary: memory.summary,
        reason: 'relevance floor',
        details: `score ${memory.score.toFixed(1)} below threshold`,
      });
      continue;
    }
    memories.push(memory);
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
  const searchOptions = {
    limit: Math.max(opts.limit * 10, 50),
    scopeProject: opts.project,
    visibility: 'automatic' as const,
  };
  const best = new Map((await searchSimilar(vaultPath, queryVec, searchOptions)).map(hit => [hit.id, hit.score]));
  // The keyword search above ran while any rewrite was in flight; wait for it only now.
  const rewritten = await opts.expansions;
  const expansions = (rewritten ?? []).filter(text => text.trim());
  for (const text of expansions) {
    for (const hit of await searchSimilar(vaultPath, await embed(text), searchOptions)) {
      if (hit.score > (best.get(hit.id) ?? -1)) best.set(hit.id, hit.score);
    }
  }
  result.expansionsUsed = expansions.length;
  const hits = [...best].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
  result.searchMs = Date.now() - searchStart;

  const byId = new Map(scoped.map((memory) => [memory.id, memory]));
  const scores = new Map(hits.map((hit) => [hit.id, hit.score]));
  // Deduplicate within the semantic ranking first. A lower-ranked keyword
  // match may still win a place on the strength of its semantic score.
  const rescueOn = Boolean(opts.relaxed) && rewritten === undefined;
  const ranked = mergeSemanticHits(hits, byId, new Set(), rescueOn ? RESCUE_MIN_SCORE : semanticMin, 'automatic');
  const rescued = new Set(
    rescueOn ? ranked.slice(0, RESCUE_SLOTS).filter(m => (scores.get(m.id) ?? 0) < semanticMin).map(m => m.id) : [],
  );
  const semanticHits = ranked.filter(m => (scores.get(m.id) ?? 0) >= semanticMin || rescued.has(m.id));
  for (const hit of hits) {
    const memory = byId.get(hit.id);
    if (hit.score < semanticMin && memory && !keywordIds.has(hit.id) && !rescued.has(hit.id)) {
      filtered.push({
        id: hit.id,
        summary: memory.summary,
        reason: 'semantic score too low',
        details: `score ${hit.score.toFixed(3)} < ${semanticMin}`,
      });
    }
  }
  for (const memory of semanticHits) {
    const score = scores.get(memory.id);
    if (score === undefined) continue;
    result.semanticScores.set(memory.id, score);
    if (!keywordIds.has(memory.id)) {
      memories.push({ ...memory, score });
      sources.set(memory.id, 'semantic');
    }
  }

  if (opts.relaxed && memories.length > opts.limit) {
    // Reserve the keyword share, fill from semantic rank, then backfill with
    // remaining keywords. Overlap consumes one slot. Preserve rendering order.
    const reserved = Math.ceil(opts.limit * KEYWORD_SHARE);
    const selected = new Set([...keywordIds].slice(0, reserved));
    for (const id of [...result.semanticScores.keys(), ...keywordIds]) {
      if (selected.size >= opts.limit) break;
      selected.add(id);
    }
    result.memories = memories.filter(memory => {
      if (selected.has(memory.id)) return true;
      sources.delete(memory.id);
      filtered.push({ id: memory.id, summary: memory.summary, reason: 'candidate cap', details: `limit ${opts.limit}` });
      return false;
    });
  }
  result.semanticRan = true;
  return result;
}

/** The selector sees both signals when an eligible memory matched both searches. */
export function signalsFor(
  set: Pick<CandidateSet, 'memories' | 'sources' | 'semanticScores'>,
): Map<string, { keyword?: number; semantic?: number }> {
  const out = new Map<string, { keyword?: number; semantic?: number }>();
  for (const memory of set.memories) {
    const semantic = set.semanticScores.get(memory.id);
    out.set(memory.id, {
      ...(set.sources.get(memory.id) === 'keyword' ? { keyword: memory.score } : {}),
      ...(semantic !== undefined ? { semantic } : {}),
    });
  }
  return out;
}
