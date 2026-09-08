import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import matter from 'gray-matter';

// Unit tests for episode utility logic
// Full integration tests require a temp vault; these test the pure logic.

describe('episode ID generation', () => {
  function generateEpisodeId(title: string, yearMonth: string): string {
    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 50)
      .replace(/-$/, '');
    return `ep-${yearMonth}-${slug}`;
  }

  it('generates correct format', () => {
    const id = generateEpisodeId('Nexus Phase 1 implementation', '2026-06');
    expect(id).toBe('ep-2026-06-nexus-phase-1-implementation');
  });

  it('strips special characters', () => {
    const id = generateEpisodeId('Testing & debugging (v2)', '2026-06');
    expect(id).toBe('ep-2026-06-testing-debugging-v2');
  });

  it('truncates long titles', () => {
    const long = 'a b c d e f g h i j k l m n o p q r s t u v w x y z aa bb cc';
    const id = generateEpisodeId(long, '2026-06');
    const slug = id.replace('ep-2026-06-', '');
    expect(slug.length).toBeLessThanOrEqual(50);
  });
});

describe('episode filter logic', () => {
  const episodes = [
    { id: 'ep-1', project: 'nexus', tags: ['memory', 'impl'], created: '2026-06-01' },
    { id: 'ep-2', project: 'heatmaps', tags: ['frontend'], created: '2026-06-15' },
    { id: 'ep-3', project: 'nexus', tags: ['cli', 'impl'], created: '2026-06-20' },
  ];

  it('filters by project', () => {
    const result = episodes.filter(e => e.project === 'nexus');
    expect(result).toHaveLength(2);
  });

  it('filters by tags (any match)', () => {
    const result = episodes.filter(e => e.tags.includes('impl'));
    expect(result).toHaveLength(2);
    expect(result.map(e => e.id)).toEqual(['ep-1', 'ep-3']);
  });

  it('respects limit', () => {
    const result = episodes.slice(0, 2);
    expect(result).toHaveLength(2);
  });
});

describe('episode listing', () => {
  it('sorts before applying the limit and scopes hook history to the active project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-episodes-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    const dir = join(root, 'episodes', '2026-09');
    await mkdir(dir, { recursive: true });
    const writeEpisode = async (
      filename: string,
      id: string,
      created: string,
      project: string,
    ) => {
      await writeFile(join(dir, filename), matter.stringify('\nSummary', {
        id,
        title: id,
        project,
        tags: [],
        created,
        memory_ids: [],
      }));
    };

    try {
      await writeEpisode('a-old.md', 'old', '2026-09-01T00:00:00.000Z', 'nexus');
      await writeEpisode('b-global.md', 'global', '2026-09-03T00:00:00.000Z', '');
      await writeEpisode('c-active.md', 'active', '2026-09-04T00:00:00.000Z', 'Nexus');
      await writeEpisode('z-other.md', 'other', '2026-09-05T00:00:00.000Z', 'other');

      const { listEpisodes } = await import('./episodes.js');
      expect((await listEpisodes({ limit: 1 }))[0].id).toBe('other');
      expect((await listEpisodes({ scopeProject: 'nexus' })).map((episode) => episode.id)).toEqual([
        'active',
        'global',
        'old',
      ]);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
});
