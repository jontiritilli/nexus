import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadVizData, type State } from './server.js';

async function setupVault(memories: Array<{ id: string; slug: string }>): Promise<string> {
  const vaultPath = await mkdtemp(join(tmpdir(), 'nexus-viz-'));
  const dir = join(vaultPath, 'global', 'preferences');
  await mkdir(dir, { recursive: true });
  const ts = '2026-01-01T00:00:00.000Z';
  for (const { id, slug } of memories) {
    await writeFile(
      join(dir, `${slug}.md`),
      [
        '---',
        `id: ${id}`,
        'type: preference',
        'tier: global',
        'project: ""',
        'tags: []',
        `created: ${ts}`,
        `last_accessed: ${ts}`,
        `last_decayed: ${ts}`,
        'access_count: 3',
        'confidence: 0.9',
        'weight: 0.5',
        'schema_version: 3',
        `summary: ${slug}`,
        'status: active',
        'supersedes: []',
        `observed_at: ${ts}`,
        'evidence_refs: []',
        'sensitivity: normal',
        'injection_policy: automatic',
        '---',
        '',
        `Body for ${slug}.`,
        '',
      ].join('\n'),
      'utf-8',
    );
  }
  return vaultPath;
}

describe('loadVizData', () => {
  it('drops memories another process removed since the last load', async () => {
    const vaultPath = await setupVault([
      { id: '11111111-1111-4111-8111-111111111111', slug: 'keeper' },
      { id: '22222222-2222-4222-8222-222222222222', slug: 'doomed' },
    ]);
    const state: State = {
      data: { build: { display: '' }, nodes: [], edges: [], metrics: null as never },
      vaultPath,
      threshold: 0.72,
    };

    try {
      const before = await loadVizData(state);
      expect(before.nodes.map((n) => n.id).sort()).toEqual([
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
      ]);

      // Simulate `nexus prune` or an MCP delete in a separate process: the
      // TTL cache in this process is never invalidated by that removal.
      await rm(join(vaultPath, 'global', 'preferences', 'doomed.md'));

      const after = await loadVizData(state);
      expect(after.nodes.map((n) => n.id)).toEqual(['11111111-1111-4111-8111-111111111111']);
      expect(after.metrics.total).toBe(1);
      // The sidebar lists are what surfaced the ghost: a stale entry there is
      // clickable and its delete would 404.
      expect(after.metrics.topAccessed.map((m) => m.id)).toEqual([
        '11111111-1111-4111-8111-111111111111',
      ]);
      expect(after.metrics.lowestRanked.map((m) => m.id)).toEqual([
        '11111111-1111-4111-8111-111111111111',
      ]);
      expect(state.data).toBe(after);
    } finally {
      await rm(vaultPath, { recursive: true, force: true });
    }
  });

  it('keeps metrics consistent with the node set it returns', async () => {
    const vaultPath = await setupVault([
      { id: '33333333-3333-4333-8333-333333333333', slug: 'one' },
      { id: '44444444-4444-4444-8444-444444444444', slug: 'two' },
    ]);
    const state: State = {
      data: { build: { display: '' }, nodes: [], edges: [], metrics: null as never },
      vaultPath,
      threshold: 0.72,
    };

    try {
      const data = await loadVizData(state);
      const ids = new Set(data.nodes.map((n) => n.id));
      expect(data.metrics.total).toBe(data.nodes.length);
      expect(data.metrics.byStatus).toEqual({ active: 2 });
      for (const entry of [...data.metrics.topAccessed, ...data.metrics.lowestRanked]) {
        expect(ids.has(entry.id)).toBe(true);
      }
    } finally {
      await rm(vaultPath, { recursive: true, force: true });
    }
  });
});
