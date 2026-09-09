import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyHistoricalRetrieval } from './audit-verify.js';
import type { Episode } from './episodes.js';
import type { Memory } from './vault.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function memory(id: string, tier: 'global' | 'project', project = ''): Memory {
  const created = '2026-01-01T00:00:00.000Z';
  return {
    id,
    type: 'context',
    tier,
    project,
    tags: [],
    created,
    last_accessed: created,
    last_decayed: created,
    access_count: 0,
    confidence: 1,
    weight: 0.5,
    content: `Fact ${id}`,
    filePath: `/vault/${id}.md`,
    schema_version: 2,
    canonical_project_id: project,
    summary: `Fact ${id}`,
    status: 'active',
    supersedes: [],
    observed_at: created,
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
  };
}

it('measures scoped recall from historical episode links without touching the vault', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-audit-verify-'));
  roots.push(root);
  const global = memory('global-memory', 'global');
  const project = memory('project-memory', 'project', 'nexus');
  const other = memory('other-memory', 'project', 'other');
  const restricted = { ...memory('restricted-memory', 'global'), injection_policy: 'never' as const };
  const episodes: Episode[] = [{
    id: 'episode-one',
    title: 'Nexus migration',
    project: 'Nexus',
    tags: [],
    created: '2026-02-01T00:00:00.000Z',
    summary: 'Validated the database migration.',
    memoryIds: [global.id, project.id, restricted.id, 'missing-memory'],
    filePath: '/vault/episode-one.md',
  }];
  const embedder = vi.fn(async () => [1, 0]);
  const searcher = vi.fn(async () => [
    { id: other.id, score: 0.99, filePath: other.filePath },
    { id: project.id, score: 0.98, filePath: project.filePath },
    { id: global.id, score: 0.97, filePath: global.filePath },
  ]);

  const result = await verifyHistoricalRetrieval(root, {
    topK: 2,
    generatedAt: '2026-09-09T00:00:00.000Z',
    memories: [global, project, other, restricted],
    episodes,
    embedder,
    searcher,
  });

  expect(result).toMatchObject({
    episodes_scanned: 1,
    episodes_evaluated: 1,
    episodes_with_hit: 1,
    eligible_links: 2,
    recalled_links: 2,
    broken_links: 1,
    episode_hit_rate: 1,
    linked_memory_recall: 1,
    misses: [],
  });
  expect(embedder).toHaveBeenCalledWith('Nexus migration\nValidated the database migration.');
  expect(searcher).toHaveBeenCalledOnce();
});
