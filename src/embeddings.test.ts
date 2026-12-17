import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chunkMemoryContent,
  lookupById,
  memoryEmbeddingChunks,
  rebuildIndex,
  searchSimilar,
  upsertEmbedding,
  upsertMemoryEmbeddings,
} from './embeddings.js';
import type { Memory } from './vault.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-embedding-chunks-'));
  roots.push(root);
  return root;
}

function memory(
  id: string,
  content: string,
  summary = 'Long-memory test',
  overrides: Partial<Memory> = {},
): Memory {
  const created = '2026-01-01T00:00:00.000Z';
  return {
    id,
    type: 'context',
    tier: 'project',
    project: 'nexus',
    canonical_project_id: 'nexus',
    tags: ['retrieval', 'test'],
    created,
    last_accessed: created,
    last_decayed: created,
    access_count: 0,
    confidence: 1,
    weight: 0.5,
    content,
    filePath: `/vault/projects/nexus/context/${id}.md`,
    schema_version: 2,
    summary,
    status: 'active',
    supersedes: [],
    observed_at: created,
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
    ...overrides,
  };
}

describe('memory embedding chunks', () => {
  it('deterministically covers a long body including its tail with bounded overlap', () => {
    const content = `${'Opening material with ordinary context. '.repeat(80)}TAIL_FACT_OMEGA`;
    const first = chunkMemoryContent(content);
    const second = chunkMemoryContent(content);

    expect(first).toEqual(second);
    expect(first.length).toBeGreaterThan(2);
    expect(first.every((chunk) => chunk.length <= 800)).toBe(true);
    expect(first.at(-1)).toContain('TAIL_FACT_OMEGA');
  });

  it('repeats concise identity and scope metadata on every body chunk', () => {
    const chunks = memoryEmbeddingChunks(memory(
      'identity',
      `${'Body detail. '.repeat(200)}Final detail.`,
      'Canonical summary',
    ));

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk).toContain('Summary: Canonical summary');
      expect(chunk).toContain('Type: context');
      expect(chunk).toContain('Scope: project/nexus');
      expect(chunk).toContain('Tags: retrieval, test');
    }
  });

  it('retrieves a tail-only fact and collapses chunk rows to one canonical memory', async () => {
    const root = await makeRoot();
    const long = memory('long', `${'Unrelated preface. '.repeat(180)}TAIL_FACT_OMEGA`);
    const short = memory('short', 'A separate short memory.', 'Short memory');
    const embedder = async (text: string): Promise<number[]> =>
      text.includes('TAIL_FACT_OMEGA') ? [1, 0] : [0, 1];

    await rebuildIndex(root, [long, short], embedder);
    const tailHits = await searchSimilar(root, [1, 0], { limit: 2 });
    const broadHits = await searchSimilar(root, [0, 1], { limit: 2 });

    expect(tailHits[0]).toMatchObject({ id: 'long' });
    expect(tailHits[0].chunkIndex).toBeGreaterThan(0);
    expect(broadHits.map((hit) => hit.id).sort()).toEqual(['long', 'short']);
    expect(new Set(broadHits.map((hit) => hit.id)).size).toBe(broadHits.length);
    expect(await lookupById(root, 'long')).toBe(long.filePath);
  });

  it('expands the row search when one very long memory fills the first chunk window', async () => {
    const root = await makeRoot();
    const dominant = memory('dominant', 'Dominant chunk material. '.repeat(2_500));
    const runnerUp = memory('runner-up', 'Runner-up material.');
    const embedder = async (text: string): Promise<number[]> =>
      text.includes('Dominant chunk material') ? [1, 0] : [0.999, 0.001];

    await rebuildIndex(root, [dominant, runnerUp], embedder);
    const hits = await searchSimilar(root, [1, 0], { limit: 2 });

    expect(hits.map((hit) => hit.id)).toEqual(['dominant', 'runner-up']);
  });

  it('adds chunked memories to a legacy single-vector table without a forced rebuild', async () => {
    const root = await makeRoot();
    const embedder = async (text: string): Promise<number[]> =>
      text.includes('LEGACY_TABLE_TAIL') ? [1, 0] : [0, 1];
    await upsertEmbedding(root, 'existing', 'Existing memory.', {
      type: 'context',
      tier: 'global',
      filePath: '/vault/global/context/existing.md',
    }, embedder);
    const long = memory('new-long', `${'Earlier material. '.repeat(180)}LEGACY_TABLE_TAIL`);

    await upsertMemoryEmbeddings(root, long, embedder);
    const hits = await searchSimilar(root, [1, 0], { limit: 5 });

    expect(hits.filter((hit) => hit.id === long.id)).toHaveLength(1);
    expect(hits[0]).toMatchObject({ id: long.id });
    expect(hits[0].chunkIndex).toBeUndefined();
  });

  it('filters lifecycle, temporal, policy, and project scope before vector ranking', async () => {
    const root = await makeRoot();
    const sameVector = async (): Promise<number[]> => [1, 0];
    const activeGlobal = memory('active-global', 'Visible global memory.', 'Global', {
      tier: 'global', project: '', canonical_project_id: '',
    });
    const activeProject = memory('active-project', 'Visible Nexus memory.');
    const otherProject = memory('other-project', 'Unrelated project memory.', 'Other', {
      project: 'other', canonical_project_id: 'other',
    });
    const archived = memory('archived', 'Archived memory.', 'Archived', { status: 'archived' });
    const onRequest = memory('on-request', 'Request-only memory.', 'Request', { injection_policy: 'on_request' });
    const expired = memory('expired', 'Expired memory.', 'Expired', {
      expires_at: '2026-01-02T00:00:00.000Z',
    });
    await rebuildIndex(root, [activeGlobal, activeProject, otherProject, archived, onRequest, expired], sameVector);

    const hits = await searchSimilar(root, [1, 0], {
      limit: 10,
      scopeProject: 'Nexus',
      visibility: 'automatic',
      nowMs: Date.parse('2026-09-09T00:00:00.000Z'),
    });

    expect(hits.map((hit) => hit.id).sort()).toEqual(['active-global', 'active-project']);

    const requestHits = await searchSimilar(root, [1, 0], {
      limit: 10,
      scopeProject: 'Nexus',
      visibility: 'request',
      nowMs: Date.parse('2026-09-09T00:00:00.000Z'),
    });
    expect(requestHits.map((hit) => hit.id).sort()).toEqual(['active-global', 'active-project', 'on-request']);
  });

  it('rebuilds a stale index row holding never as on_request', async () => {
    const root = await makeRoot();
    const sameVector = async (): Promise<number[]> => [1, 0];
    // A memory object as an older build might have produced it.
    const stale = memory('stale', 'Stale policy row.', 'Stale', { injection_policy: 'never' as never });
    await rebuildIndex(root, [stale], sameVector);
    const lancedb = await import('@lancedb/lancedb');
    const table = await (await lancedb.connect(join(root, '_lancedb'))).openTable('memories');
    const rows = await table.query().toArray();
    expect(rows.map((row: any) => row.injectionPolicy)).toEqual(['on_request']);
    const hits = await searchSimilar(root, [1, 0], { limit: 5, visibility: 'request' });
    expect(hits.map((hit) => hit.id)).toEqual(['stale']);
    const automatic = await searchSimilar(root, [1, 0], { limit: 5, visibility: 'automatic' });
    expect(automatic).toEqual([]);
  });
});
