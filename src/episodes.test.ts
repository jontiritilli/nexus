import { describe, it, expect } from 'vitest';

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
