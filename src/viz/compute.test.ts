import { describe, expect, it } from 'vitest';
import { canonicalVectorMap, computeVizData } from './compute.js';
import { BUILD_INFO } from '../version.js';

describe('canonicalVectorMap', () => {
  it('averages chunk vectors and normalizes one representative per memory', () => {
    const vectors = canonicalVectorMap([
      { id: 'long', vector: [1, 0] },
      { id: 'long', vector: [0, 1] },
      { id: 'short', vector: [0, 2] },
    ]);

    expect([...vectors.keys()].sort()).toEqual(['long', 'short']);
    expect(vectors.get('long')?.[0]).toBeCloseTo(Math.SQRT1_2);
    expect(vectors.get('long')?.[1]).toBeCloseTo(Math.SQRT1_2);
    expect(vectors.get('short')).toEqual([0, 1]);
  });

  it('retains legacy one-row vectors', () => {
    expect(canonicalVectorMap([{ id: 'legacy', vector: [3, 4] }]).get('legacy'))
      .toEqual([0.6, 0.8]);
  });
});

describe('computeVizData', () => {
  const base = {
    type: 'context' as const,
    tier: 'global' as const,
    project: '',
    canonical_project_id: '',
    content: 'Body text.',
    summary: 'Body text.',
    tags: ['audit'],
    confidence: 1,
    schema_version: 2 as const,
    sensitivity: 'normal' as const,
    injection_policy: 'automatic' as const,
    supersedes: [] as string[],
    evidence_refs: [] as string[],
    filePath: '/tmp/nexus/global/context/x.md',
  };

  function memory(over: Record<string, unknown>): any {
    const created = '2026-01-01T00:00:00.000Z';
    return {
      ...base,
      created,
      last_accessed: created,
      last_decayed: created,
      observed_at: created,
      access_count: 0,
      weight: 0.5,
      status: 'active',
      ...over,
    };
  }

  // No LanceDB in the temp path, so vectors are absent and only the
  // non-vector parts of the payload are exercised — which is what the new
  // lifecycle/prune/build fields live in.
  const vaultPath = '/tmp/nexus-viz-test-does-not-exist';

  it('counts lifecycle status and carries it onto every node', async () => {
    const data = await computeVizData(
      [
        memory({ id: 'a', status: 'active' }),
        memory({ id: 'b', status: 'archived' }),
        memory({ id: 'c', status: 'superseded' }),
        memory({ id: 'd', status: 'archived' }),
      ],
      vaultPath,
    );

    expect(data.metrics.byStatus).toEqual({ active: 1, archived: 2, superseded: 1 });
    expect(data.nodes.map((n) => n.status).sort()).toEqual(['active', 'archived', 'archived', 'superseded']);
  });

  it('emits declared supersession lineage as edges regardless of similarity', async () => {
    const data = await computeVizData(
      [
        memory({ id: 'old-one', status: 'superseded' }),
        memory({ id: 'new-one', supersedes: ['old-one', 'never-existed'] }),
      ],
      vaultPath,
    );

    // The dangling 'never-existed' reference is dropped rather than drawn.
    expect(data.edges).toEqual([
      { source: 'old-one', target: 'new-one', similarity: 1, kind: 'supersedes' },
    ]);
  });

  it('resolves prune candidacy against the injected clock', async () => {
    const stale = memory({
      id: 'stale',
      weight: 0.1,
      access_count: 0,
      last_accessed: '2026-01-01T00:00:00.000Z',
    });

    const early = await computeVizData([stale], vaultPath, 0.72, Date.parse('2026-01-02T00:00:00.000Z'));
    const late = await computeVizData([stale], vaultPath, 0.72, Date.parse('2027-01-01T00:00:00.000Z'));

    expect(early.nodes[0].prune_candidate).toBe(false);
    expect(late.nodes[0].prune_candidate).toBe(true);
    expect(late.nodes[0].prune_reason).toBeTruthy();
  });

  it('reports the same build identity the CLI and MCP server use', async () => {
    const data = await computeVizData([memory({ id: 'a' })], vaultPath);
    expect(data.build.display).toBe(BUILD_INFO.display);
  });
});
