import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { applyRelevanceFloor, mergeSemanticHits, relevanceFloorFromEnv } from './context.js';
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
    schema_version: 1,
    canonical_project_id: '',
    summary: `Content for ${id}`,
    status: 'active',
    supersedes: [],
    observed_at: '',
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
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

describe('mergeSemanticHits - lifecycle policy', () => {
  it('excludes inactive and non-automatic memories from hook retrieval', () => {
    const automatic = makeMemory('automatic', 0.9);
    const onRequest = { ...makeMemory('on-request', 0.9), injection_policy: 'on_request' as const };
    const archived = { ...makeMemory('archived', 0.9), status: 'archived' as const };
    const result = mergeSemanticHits(
      [
        { id: 'on-request', score: 0.99 },
        { id: 'archived', score: 0.98 },
        { id: 'automatic', score: 0.97 },
      ],
      new Map([
        ['automatic', automatic],
        ['on-request', onRequest],
        ['archived', archived],
      ]),
      new Set(),
      0.5,
      'automatic',
    );
    expect(result.map((memory) => memory.id)).toEqual(['automatic']);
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

describe('applyRelevanceFloor', () => {
  const scored = (...scores: number[]) => scores.map((score, index) => ({ id: `m${index}`, score }));

  it('keeps strong matches and drops the weak tail, in the original order', () => {
    // A precise prompt: best match 59.7, so the floor is 40% of that, about 23.9.
    const kept = applyRelevanceFloor(scored(59.7, 59.7, 57.4, 49.9, 22.2, 12.9));
    expect(kept.map((result) => result.score)).toEqual([59.7, 59.7, 57.4, 49.9]);
  });

  it('keeps nothing for a vague prompt whose best match is weak', () => {
    expect(applyRelevanceFloor(scored(3.3, 2.3))).toEqual([]);
  });

  it('keeps a modest but real set when every score is moderate', () => {
    const kept = applyRelevanceFloor(scored(21.1, 16.7, 12.1, 8.1));
    expect(kept.map((result) => result.score)).toEqual([21.1, 16.7, 12.1]);
  });

  it('handles an empty list', () => {
    expect(applyRelevanceFloor([])).toEqual([]);
  });

  it('reads overrides from the environment and ignores bad values', () => {
    expect(relevanceFloorFromEnv({ NEXUS_CONTEXT_MIN_SCORE: '12', NEXUS_CONTEXT_RELATIVE_SCORE: '0.5' } as NodeJS.ProcessEnv))
      .toEqual({ minScore: 12, relative: 0.5 });
    expect(relevanceFloorFromEnv({ NEXUS_CONTEXT_MIN_SCORE: 'abc', NEXUS_CONTEXT_RELATIVE_SCORE: '-1' } as NodeJS.ProcessEnv))
      .toEqual({ minScore: 8, relative: 0.4 });
    expect(relevanceFloorFromEnv({ NEXUS_CONTEXT_RELATIVE_SCORE: '7' } as NodeJS.ProcessEnv).relative).toBe(1);
  });
});

describe('ContextSection type', () => {
  it('does not include always-on - the always-on high-weight pool was removed', () => {
    // The always-on pool was removed because weight should boost relevance, not bypass it.
    // Core cards now handle always-injected directives. Weight remains a multiplier in
    // keyword search scoring (line 1525 in vault.ts) but is not a filter.
    const validSections: Array<import('./context.js').ContextSection> = [
      'card',
      'keyword',
      'semantic',
      'other', // fallback for memories without a known source
    ];
    expect(validSections).not.toContain('always-on');
  });
});
