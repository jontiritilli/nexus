import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gatherCandidates, signalsFor } from './select-context.js';
import * as vault from './vault.js';
import * as embeddings from './embeddings.js';

vi.mock('./vault.js', () => ({
  getVaultPath: vi.fn(async () => '/tmp/none'),
  searchMemories: vi.fn(),
  listMemories: vi.fn(),
}));
vi.mock('./embeddings.js', () => ({ embed: vi.fn(async () => [0]), searchSimilar: vi.fn() }));

function mem(id: string, score = 0) {
  return { id, summary: `summary ${id}`, content: id, confidence: 1, injection_policy: 'automatic', status: 'active', sensitivity: 'normal', score } as never;
}

describe('signalsFor', () => {
  it('maps the score to the signal of its source', () => {
    const set = {
      memories: [{ id: 'a', score: 12 }, { id: 'b', score: 0.7 }] as never,
      semanticScores: new Map([['b', 0.7]]),
      sources: new Map([['a', 'keyword' as const], ['b', 'semantic' as const]]),
    };
    const out = signalsFor(set);
    expect(out.get('a')).toEqual({ keyword: 12 });
    expect(out.get('b')).toEqual({ semantic: 0.7 });
  });
});

describe('gatherCandidates relaxed thresholds', () => {
  beforeEach(() => {
    const keyword = Array.from({ length: 20 }, (_, i) => mem(`k${i}`, i === 0 ? 50 : i < 12 ? 10 : 4));
    vi.mocked(vault.searchMemories).mockResolvedValue(keyword);
    const all = [...keyword, ...Array.from({ length: 15 }, (_, i) => mem(`s${i}`))];
    vi.mocked(vault.listMemories).mockResolvedValue(all);
    vi.mocked(embeddings.searchSimilar).mockResolvedValue([
      ...Array.from({ length: 15 }, (_, i) => ({ id: `s${i}`, score: 0.6 - i * 0.02 })),
    ] as never);
  });

  it('keeps today thresholds when not relaxed', async () => {
    const set = await gatherCandidates({ query: 'deploy', project: undefined, limit: 20, semantic: true });
    // The default floor (8, or 0.4 of the top score of 50) drops the 4 and 10 scores.
    expect(set.memories.filter((m) => set.sources.get(m.id) === 'keyword')).toHaveLength(1);
  });

  it('relaxes thresholds but never offers more than the limit', async () => {
    const set = await gatherCandidates({ query: 'deploy', project: undefined, limit: 20, semantic: true, relaxed: true });
    expect(set.memories.length).toBeLessThanOrEqual(20);
    expect(set.memories.filter((m) => set.sources.get(m.id) === 'keyword').length).toBeGreaterThanOrEqual(12);
    expect(set.memories.some((m) => set.sources.get(m.id) === 'semantic')).toBe(true);
    expect(set.filtered.some((f) => f.reason === 'candidate cap')).toBe(true);
  });

  describe('query expansions', () => {
    const pool = Array.from({ length: 4 }, (_, i) => mem(`e${i}`));
    beforeEach(() => {
      vi.mocked(vault.searchMemories).mockResolvedValue([]);
      vi.mocked(vault.listMemories).mockResolvedValue(pool);
      vi.mocked(embeddings.embed).mockImplementation(async (text: string) => [text.length]);
      // The original query (length 4) finds nothing useful. The restatement (length 9) finds e3 strongly.
      vi.mocked(embeddings.searchSimilar).mockImplementation((async (_v: string, vec: number[]) =>
        vec[0] === 9
          ? [{ id: 'e3', score: 0.62 }, { id: 'e0', score: 0.05 }]
          : [{ id: 'e0', score: 0.2 }, { id: 'e1', score: 0.18 }, { id: 'e2', score: 0.15 }, { id: 'e3', score: 0.12 }]) as never);
    });

    it('keeps each memory best score across the query and its restatements', async () => {
      const set = await gatherCandidates({ query: 'stay', project: undefined, limit: 20, semantic: true, relaxed: true, expansions: ['fits well'] });
      expect(set.semanticScores.get('e3')).toBe(0.62);
      // The rewrite replaces rescue: a weak hit from the original query is no longer offered.
      expect(set.semanticScores.has('e0')).toBe(false);
      expect(set.expansionsUsed).toBe(1);
      expect(set.memories[0].id).toBe('e3');
    });

    it('accepts a promise and ignores blank restatements', async () => {
      const set = await gatherCandidates({ query: 'stay', project: undefined, limit: 20, semantic: true, relaxed: true, expansions: Promise.resolve(['fits well', '  ']) });
      expect(set.expansionsUsed).toBe(1);
      expect(set.semanticScores.get('e3')).toBe(0.62);
    });

    it('turns rescue off when a rewrite ran, even with nothing to add', async () => {
      const set = await gatherCandidates({ query: 'stay', project: undefined, limit: 20, semantic: true, relaxed: true, expansions: [] });
      expect(set.memories).toHaveLength(0);
    });

    it('keeps rescue on when the rewrite failed and left expansions undefined', async () => {
      const set = await gatherCandidates({ query: 'stay', project: undefined, limit: 20, semantic: true, relaxed: true, expansions: Promise.resolve(undefined) });
      expect(set.memories.map(m => m.id)).toEqual(['e0', 'e1', 'e2']);
    });

    it('behaves as before with no restatements', async () => {
      const set = await gatherCandidates({ query: 'stay', project: undefined, limit: 20, semantic: true, relaxed: true });
      expect(set.expansionsUsed).toBe(0);
      // Fourth by similarity and below the cutoff: outside the three rescue slots.
      expect(set.semanticScores.has('e3')).toBe(false);
    });
  });

  describe('paraphrase rescue slots', () => {
    const weak = Array.from({ length: 6 }, (_, i) => mem(`w${i}`));
    beforeEach(() => {
      vi.mocked(vault.searchMemories).mockResolvedValue([]);
      vi.mocked(vault.listMemories).mockResolvedValue(weak);
      vi.mocked(embeddings.searchSimilar).mockResolvedValue([
        { id: 'w0', score: 0.22 },
        { id: 'w1', score: 0.18 },
        { id: 'w2', score: 0.15 },
        { id: 'w3', score: 0.14 },
        { id: 'w4', score: 0.09 },
        { id: 'w5', score: 0.05 },
      ] as never);
    });

    it('offers the top three semantic hits below the cutoff in selector mode', async () => {
      const set = await gatherCandidates({ query: 'stay fit', project: undefined, limit: 20, semantic: true, relaxed: true });
      expect(set.memories.map(m => m.id)).toEqual(['w0', 'w1', 'w2']);
      expect(signalsFor(set).get('w0')).toEqual({ semantic: 0.22 });
      expect(set.filtered.map(f => f.id)).toEqual(['w3', 'w4', 'w5']);
    });

    it('never rescues below the hard floor', async () => {
      vi.mocked(embeddings.searchSimilar).mockResolvedValue([
        { id: 'w0', score: 0.09 },
        { id: 'w1', score: 0.05 },
      ] as never);
      const set = await gatherCandidates({ query: 'stay fit', project: undefined, limit: 20, semantic: true, relaxed: true });
      expect(set.memories).toHaveLength(0);
    });

    it('does not rescue outside selector mode', async () => {
      const set = await gatherCandidates({ query: 'stay fit', project: undefined, limit: 20, semantic: true });
      expect(set.memories).toHaveLength(0);
    });
  });

  it('keeps the strongest semantic hit even when its keyword rank falls outside the reserved share', async () => {
    const keyword = Array.from({ length: 13 }, (_, i) => mem(`k${i}`, 30 - i));
    const semantic = Array.from({ length: 10 }, (_, i) => mem(`s${i}`));
    vi.mocked(vault.searchMemories).mockResolvedValue(keyword);
    vi.mocked(vault.listMemories).mockResolvedValue([...keyword, ...semantic]);
    vi.mocked(embeddings.searchSimilar).mockResolvedValue([
      { id: 'k12', score: 0.9 },
      { id: 'k0', score: 0.8 },
      ...semantic.map((_, i) => ({ id: `s${i}`, score: 0.7 - i / 100 })),
    ] as never);

    const set = await gatherCandidates({ query: 'harvest', project: undefined, limit: 20, semantic: true, relaxed: true });
    const ids = set.memories.map(m => m.id);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
    expect(ids).toContain('k12');
    expect(ids).toContain('s6');
    expect(ids).not.toContain('s7');
    expect(signalsFor(set).get('k12')).toEqual({ keyword: 18, semantic: 0.9 });
    expect(set.filtered.map(m => m.id)).not.toContain('k12');
  });

  it('keeps every keyword match that passes the relaxed floor when semantic adds nothing', async () => {
    vi.mocked(embeddings.searchSimilar).mockResolvedValue([] as never);
    const set = await gatherCandidates({ query: 'deploy', project: undefined, limit: 20, semantic: true, relaxed: true });
    // The relaxed floor (0.15 of the top score) keeps scores of 10 and 50, not 4.
    expect(set.memories.length).toBe(12);
  });
});
