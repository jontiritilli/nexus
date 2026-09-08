import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { mergeSemanticHits } from './context.js';
import type { Memory } from './vault.js';

function makeMemory(id: string, confidence: number): Memory {
  return {
    id,
    type: 'preference',
    tier: 'global',
    project: '',
    tags: [],
    created: '',
    last_accessed: '',
    last_decayed: '',
    access_count: 0,
    confidence,
    weight: 0.5,
    content: `Content for ${id}`,
    filePath: `/fake/${id}.md`,
  };
}

// T1.2: semantic merge helper filters hits with confidence < 0.5
describe('mergeSemanticHits - confidence filter (T1.2)', () => {
  it('excludes memories with confidence < 0.5', () => {
    const memA = makeMemory('a', 0.4);
    const memB = makeMemory('b', 0.5);
    const memC = makeMemory('c', 0.8);
    const memMap = new Map([['a', memA], ['b', memB], ['c', memC]]);
    const seen = new Set<string>();

    const hits = [
      { id: 'a', score: 0.95 },
      { id: 'b', score: 0.90 },
      { id: 'c', score: 0.85 },
    ];

    const result = mergeSemanticHits(hits, memMap, seen);
    const ids = result.map((m) => m.id);
    expect(ids).not.toContain('a');
    expect(ids).toContain('b');
    expect(ids).toContain('c');
  });

  it('includes memories at exactly confidence 0.5', () => {
    const mem = makeMemory('x', 0.5);
    const memMap = new Map([['x', mem]]);
    const seen = new Set<string>();
    const result = mergeSemanticHits([{ id: 'x', score: 0.9 }], memMap, seen);
    expect(result.map((m) => m.id)).toContain('x');
  });
});

// T1.3: semantic merge helper deduplicates ids already in seen set
describe('mergeSemanticHits - deduplication (T1.3)', () => {
  it('skips ids already in the seen set', () => {
    const mem = makeMemory('a', 0.9);
    const memMap = new Map([['a', mem]]);
    const seen = new Set(['a']);

    const result = mergeSemanticHits([{ id: 'a', score: 0.99 }], memMap, seen);
    expect(result).toHaveLength(0);
  });

  it('adds accepted ids to the seen set', () => {
    const mem = makeMemory('b', 0.9);
    const memMap = new Map([['b', mem]]);
    const seen = new Set<string>();

    mergeSemanticHits([{ id: 'b', score: 0.9 }], memMap, seen);
    expect(seen.has('b')).toBe(true);
  });
});

// T1.4: ordering — hits order preserved (already similarity-ranked)
describe('mergeSemanticHits - ordering (T1.4)', () => {
  it('preserves hits order (highest similarity first)', () => {
    const mems = ['a', 'b', 'c'].map((id) => makeMemory(id, 0.9));
    const memMap = new Map(mems.map((m) => [m.id, m]));
    const seen = new Set<string>();

    const hits = [
      { id: 'a', score: 0.95 },
      { id: 'b', score: 0.90 },
      { id: 'c', score: 0.80 },
    ];

    const result = mergeSemanticHits(hits, memMap, seen);
    expect(result.map((m) => m.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('mergeSemanticHits - relevance floor', () => {
  it('excludes low-similarity vector noise', () => {
    const mem = makeMemory('noise', 0.9);
    const result = mergeSemanticHits(
      [{ id: 'noise', score: 0.33 }],
      new Map([['noise', mem]]),
      new Set(),
    );
    expect(result).toEqual([]);
  });
});

// T1.1: InjectionRecord type includes embedMs, searchMs, semantic fields
describe('InjectionRecord fields (T1.1)', () => {
  it('InjectionRecord accepts optional timing and semantic fields', async () => {
    const { recordInjection } = await import('./metrics.js');
    const dir = await mkdtemp(join(tmpdir(), 'nexus-metrics-test-'));
    try {
      // TypeScript compilation ensures these fields exist; runtime check ensures no throws
      await expect(
        recordInjection(
          {
            ts: new Date().toISOString(),
            durationMs: 100,
            memoryCount: 3,
            estimatedTokens: 50,
            memoryIds: ['a', 'b'],
            embedMs: 400,
            searchMs: 50,
            semantic: true,
          },
          { path: join(dir, 'metrics.jsonl') },
        ),
      ).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
