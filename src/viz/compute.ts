import { assessPruneEligibility, type Memory } from '../vault.js';
import { BUILD_INFO } from '../version.js';

export interface VizNode {
  id: string;
  type: string;
  tier: string;
  project: string;
  canonical_project_id: string;
  title: string;
  summary: string;
  content: string;
  tags: string[];
  weight: number;
  confidence: number;
  access_count: number;
  created: string;
  last_accessed: string;
  last_decayed: string;
  schema_version: number;
  status: string;
  sensitivity: string;
  injection_policy: string;
  supersedes: string[];
  observed_at: string;
  valid_from?: string;
  expires_at?: string;
  evidence_refs: string[];
  prune_candidate: boolean;
  prune_reason: string;
  pcaX: number;
  pcaY: number;
  centrality: number;
  source?: 'manual' | 'extract';
  session_id?: string;
  derived_from?: string[];
}

export interface VizEdge {
  source: string;
  target: string;
  similarity: number;
  /**
   * `similarity` edges come from vector proximity and are threshold-dependent.
   * `supersedes` edges are declared lineage read from frontmatter, so they are
   * always present regardless of the similarity threshold.
   */
  kind: 'similarity' | 'supersedes';
}

export interface VizMetrics {
  total: number;
  byType: Record<string, number>;
  byTier: Record<string, number>;
  byStatus: Record<string, number>;
  topAccessed: Array<{ id: string; title: string; access_count: number; type: string }>;
  lowestRanked: Array<{ id: string; title: string; weight: number; type: string }>;
}

export interface VizData {
  build: { display: string; builtAt?: string };
  nodes: VizNode[];
  edges: VizEdge[];
  metrics: VizMetrics;
}

function pcaProject(vectors: number[][]): { x: number[]; y: number[] } {
  const N = vectors.length;
  const D = vectors[0]?.length ?? 0;
  if (N < 3 || D === 0) return { x: vectors.map(() => 0), y: vectors.map(() => 0) };

  // Center each dimension
  const mean = new Array(D).fill(0) as number[];
  for (const v of vectors) for (let d = 0; d < D; d++) mean[d] += v[d] / N;
  const centered = vectors.map(v => v.map((x, d) => x - mean[d]));

  // Gram matrix G = X·X^T  (N×N, symmetric — upper triangle only then mirror)
  const G: number[][] = Array.from({ length: N }, () => new Array(N).fill(0));
  for (let i = 0; i < N; i++) {
    G[i][i] = 0;
    for (let j = i + 1; j < N; j++) {
      let dot = 0;
      for (let d = 0; d < D; d++) dot += centered[i][d] * centered[j][d];
      G[i][j] = G[j][i] = dot;
    }
  }

  const scores: number[][] = [];
  const def = G.map(row => [...row]);

  for (let pc = 0; pc < 2; pc++) {
    // Initialise with a spread vector to avoid degenerate starts
    let u: number[] = Array.from({ length: N }, (_, i) => Math.cos(i * (pc + 1) * 1.3 + pc * 0.7));
    let lambda = 0;
    for (let iter = 0; iter < 250; iter++) {
      const nu = def.map(row => row.reduce((s, g, j) => s + g * u[j], 0));
      lambda = Math.sqrt(nu.reduce((s, x) => s + x * x, 0));
      if (lambda < 1e-12) break;
      const next = nu.map(x => x / lambda);
      const diff = next.reduce((s, x, i) => s + Math.abs(x - u[i]), 0);
      u = next;
      if (diff < 1e-9) break;
    }
    scores.push(u.map(x => x * Math.sqrt(Math.max(0, lambda))));
    // Deflate: remove variance explained by this eigenvector
    for (let i = 0; i < N; i++)
      for (let j = 0; j < N; j++)
        def[i][j] -= lambda * u[i] * u[j];
  }

  return {
    x: scores[0] ?? vectors.map(() => 0),
    y: scores[1] ?? vectors.map(() => 0),
  };
}

function normalize(values: number[]): number[] {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min;
  if (range < 1e-10) return values.map(() => 0.5);
  return values.map(v => (v - min) / range);
}

function memoryTitle(m: Memory): string {
  return (m.title ?? m.content.split('\n')[0].replace(/^#+\s*/, '').trim()).slice(0, 80) || m.id;
}

/** Collapse chunk vectors into one normalized representative per memory. */
export function canonicalVectorMap(
  rows: Array<{ id: string; vector: Float32Array | number[] }>,
): Map<string, number[]> {
  const accumulators = new Map<string, { sum: number[]; count: number }>();
  for (const row of rows) {
    const vector = Array.from(row.vector);
    if (vector.length === 0) continue;
    const current = accumulators.get(row.id);
    if (!current) {
      accumulators.set(row.id, { sum: vector, count: 1 });
      continue;
    }
    if (current.sum.length !== vector.length) continue;
    for (let index = 0; index < vector.length; index++) current.sum[index] += vector[index];
    current.count++;
  }

  const result = new Map<string, number[]>();
  for (const [id, { sum, count }] of accumulators) {
    const average = sum.map((value) => value / count);
    const norm = Math.sqrt(average.reduce((total, value) => total + value ** 2, 0));
    result.set(id, norm > 0 ? average.map((value) => value / norm) : average);
  }
  return result;
}

export async function computeVizData(
  memories: Memory[],
  vaultPath: string,
  threshold = 0.72,
  nowMs = Date.now(),
): Promise<VizData> {
  // Pull all vectors from LanceDB in one scan
  let vectorMap = new Map<string, number[]>();
  try {
    const { join } = await import('path');
    const lancedb = await import('@lancedb/lancedb');
    const db = await lancedb.connect(join(vaultPath, '_lancedb'));
    const names = await db.tableNames();
    if (names.includes('memories')) {
      const tbl = await db.openTable('memories');
      const rows = await tbl.query().toArray();
      vectorMap = canonicalVectorMap(rows as Array<{ id: string; vector: Float32Array }>);
    }
  } catch {
    // LanceDB unavailable — PCA and similarity graph will be skipped
  }

  const withVectors = memories.filter(m => vectorMap.has(m.id));
  const vectors = withVectors.map(m => vectorMap.get(m.id)!);

  // PCA: project 384-dim embeddings → 2D via Gram matrix power iteration
  const pcaCoords = new Map<string, { x: number; y: number }>();
  if (vectors.length >= 3) {
    const proj = pcaProject(vectors);
    const nx = normalize(proj.x);
    const ny = normalize(proj.y);
    for (let i = 0; i < withVectors.length; i++) {
      pcaCoords.set(withVectors[i].id, { x: nx[i], y: ny[i] });
    }
  }

  // Cosine similarity graph: vectors are L2-normalised so dot = cosine
  const edges: VizEdge[] = [];
  // Mean pairwise cosine similarity — threshold-independent centrality.
  // Accumulated in the same O(N²) loop to avoid a second pass.
  const simSumMap = new Map<string, number>(withVectors.map(m => [m.id, 0]));

  for (let i = 0; i < withVectors.length; i++) {
    const vi = vectors[i];
    for (let j = i + 1; j < withVectors.length; j++) {
      const vj = vectors[j];
      let sim = 0;
      for (let d = 0; d < vi.length; d++) sim += vi[d] * vj[d];
      simSumMap.set(withVectors[i].id, (simSumMap.get(withVectors[i].id) ?? 0) + sim);
      simSumMap.set(withVectors[j].id, (simSumMap.get(withVectors[j].id) ?? 0) + sim);
      if (sim >= threshold) {
        edges.push({ source: withVectors[i].id, target: withVectors[j].id, similarity: sim, kind: 'similarity' });
      }
    }
  }

  // Declared supersession lineage. Emitted independently of the similarity
  // threshold so a split or merge stays visible even when the predecessor and
  // successor are not close neighbours in vector space.
  const knownIds = new Set(memories.map(m => m.id));
  for (const memory of memories) {
    for (const predecessorId of memory.supersedes) {
      if (!knownIds.has(predecessorId)) continue;
      edges.push({ source: predecessorId, target: memory.id, similarity: 1, kind: 'supersedes' });
    }
  }

  // Divide each sum by (N-1) peers to get mean similarity in [0, 1].
  // Memories without vectors (no embedding) get 0.
  const peerCount = Math.max(1, withVectors.length - 1);
  const centralityMap = new Map<string, number>(
    withVectors.map(m => [m.id, (simSumMap.get(m.id) ?? 0) / peerCount]),
  );

  const nodes: VizNode[] = memories.map(m => {
    const pruning = assessPruneEligibility(m, { nowMs });
    return {
      id: m.id,
      type: m.type,
      tier: m.tier,
      project: m.project,
      canonical_project_id: m.canonical_project_id,
      title: memoryTitle(m),
      summary: m.summary,
      content: m.content,
      tags: m.tags,
      weight: m.weight,
      confidence: m.confidence,
      access_count: m.access_count,
      created: m.created,
      last_accessed: m.last_accessed,
      last_decayed: m.last_decayed,
      schema_version: m.schema_version,
      status: m.status,
      sensitivity: m.sensitivity,
      injection_policy: m.injection_policy,
      supersedes: m.supersedes,
      observed_at: m.observed_at,
      ...(m.valid_from ? { valid_from: m.valid_from } : {}),
      ...(m.expires_at ? { expires_at: m.expires_at } : {}),
      evidence_refs: m.evidence_refs,
      prune_candidate: pruning.candidate,
      prune_reason: pruning.reason,
      pcaX: pcaCoords.get(m.id)?.x ?? 0.5,
      pcaY: pcaCoords.get(m.id)?.y ?? 0.5,
      centrality: centralityMap.get(m.id) ?? 0,
      ...(m.source ? { source: m.source } : {}),
      ...(m.session_id ? { session_id: m.session_id } : {}),
      ...(m.derived_from?.length ? { derived_from: m.derived_from } : {}),
    };
  });

  const byType: Record<string, number> = {};
  const byTier: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  for (const m of memories) {
    byType[m.type] = (byType[m.type] ?? 0) + 1;
    byTier[m.tier] = (byTier[m.tier] ?? 0) + 1;
    byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
  }

  const topAccessed = [...memories]
    .sort((a, b) => b.access_count - a.access_count)
    .slice(0, 8)
    .map(m => ({ id: m.id, title: memoryTitle(m).slice(0, 60), access_count: m.access_count, type: m.type }));

  const lowestRanked = [...memories]
    .filter(m => m.type !== 'decision')
    .sort((a, b) => a.weight - b.weight)
    .slice(0, 8)
    .map(m => ({ id: m.id, title: memoryTitle(m).slice(0, 60), weight: m.weight, type: m.type }));

  return {
    build: {
      display: BUILD_INFO.display,
      ...(BUILD_INFO.builtAt ? { builtAt: BUILD_INFO.builtAt } : {}),
    },
    nodes,
    edges,
    metrics: { total: memories.length, byType, byTier, byStatus, topAccessed, lowestRanked },
  };
}
