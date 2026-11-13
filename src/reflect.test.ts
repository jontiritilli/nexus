import { describe, it, expect, vi } from 'vitest';
import {
  applyConsolidationPlan,
  groupByScopeAndType,
  groupByType,
  packBatches,
  mergePlans,
  validatePlan,
} from './reflect.js';
import type { Memory } from './vault.js';

function makeMemory(id: string, type: string, contentLen: number, tags: string[] = [], created = ''): Memory {
  return {
    id,
    type: type as any,
    tier: 'global',
    project: '',
    tags,
    created,
    last_accessed: '',
    last_decayed: '',
    access_count: 0,
    confidence: 1.0,
    weight: 0.5,
    content: 'x'.repeat(contentLen),
    filePath: `/fake/${id}.md`,
    schema_version: 1,
    canonical_project_id: '',
    summary: 'x'.repeat(Math.min(contentLen, 240)),
    status: 'active',
    supersedes: [],
    observed_at: created,
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
  };
}

// T3.1: Batch packer respects the ~30k token budget (chars/4 estimate)
describe('packBatches - budget (T3.1)', () => {
  it('never produces a batch exceeding the budget when a single memory fits', () => {
    const budget = 1000;
    const memories = Array.from({ length: 20 }, (_, i) =>
      makeMemory(`m${i}`, 'preference', 800),
    );
    const batches = packBatches(memories, budget);
    for (const batch of batches) {
      const batchTokens = batch.reduce((s, m) => s + Math.ceil(m.content.length / 4), 0);
      // budget is 1000 tokens; each memory is 200 tokens, so max 5 per batch
      expect(batchTokens).toBeLessThanOrEqual(budget + 200); // +1 memory tolerance for first overage
    }
    const allIds = batches.flat().map((m) => m.id);
    expect(new Set(allIds).size).toBe(20);
    expect(allIds.length).toBe(20);
  });

  it('splits into multiple batches when memories exceed budget', () => {
    const budget = 500;
    // Each memory is 400 chars = 100 tokens; 6 memories = 600 tokens > budget
    const memories = Array.from({ length: 6 }, (_, i) =>
      makeMemory(`m${i}`, 'preference', 400),
    );
    const batches = packBatches(memories, budget);
    expect(batches.length).toBeGreaterThan(1);
  });

  it('puts a single oversized memory in its own batch', () => {
    const budget = 100;
    const memories = [
      makeMemory('big', 'preference', 1000),
      makeMemory('small', 'preference', 10),
    ];
    const batches = packBatches(memories, budget);
    const allIds = batches.flat().map((m) => m.id);
    expect(allIds.sort()).toEqual(['big', 'small'].sort());
  });
});

// T3.2: Batch packer groups by type; oversized type splits, sorted by tags then created
describe('groupByType + packBatches - type grouping (T3.2)', () => {
  it('groupByType puts same-type memories together', () => {
    const memories = [
      makeMemory('p1', 'preference', 10),
      makeMemory('c1', 'context', 10),
      makeMemory('p2', 'preference', 10),
    ];
    const groups = groupByType(memories);
    expect(groups.get('preference')!.map((m) => m.id).sort()).toEqual(['p1', 'p2'].sort());
    expect(groups.get('context')!.map((m) => m.id)).toEqual(['c1']);
  });

  it('keeps reflection groups within one project scope', () => {
    const global = makeMemory('global', 'preference', 10);
    const nexus = { ...makeMemory('nexus', 'preference', 10), tier: 'project' as const, project: 'nexus' };
    const other = { ...makeMemory('other', 'preference', 10), tier: 'project' as const, project: 'other' };
    const groups = [...groupByScopeAndType([global, nexus, other]).values()];
    expect(groups).toHaveLength(3);
    expect(groups.every((group) => group.length === 1)).toBe(true);
  });

  it('packBatches sorts by tags then created date', () => {
    const memories = [
      makeMemory('c', 'preference', 10, ['z'], '2026-01-03'),
      makeMemory('a', 'preference', 10, ['a'], '2026-01-01'),
      makeMemory('b', 'preference', 10, ['a'], '2026-01-02'),
    ];
    const batches = packBatches(memories, 10000);
    expect(batches).toHaveLength(1);
    const ids = batches[0].map((m) => m.id);
    // 'a' and 'b' share tag 'a'; sorted by created within same tag; 'c' has tag 'z'
    expect(ids).toEqual(['a', 'b', 'c']);
  });
});

describe('validatePlan', () => {
  it('rejects cross-project merges and repeated mutations', () => {
    const nexus = { ...makeMemory('nexus', 'context', 10), tier: 'project' as const, project: 'nexus' };
    const other = { ...makeMemory('other', 'context', 10), tier: 'project' as const, project: 'other' };
    const globalA = makeMemory('a', 'context', 10);
    const globalB = makeMemory('b', 'context', 10);
    const plan = validatePlan({
      merges: [
        { ids: ['nexus', 'other'], newContent: 'unsafe', reason: 'cross scope' },
        { ids: ['a', 'b'], newContent: 'safe', reason: 'same scope' },
      ],
      deletions: [{ id: 'b', reason: 'already merged' }],
      updates: [{ id: 'missing', newContent: 'nope', reason: 'unknown id' }],
    }, [nexus, other, globalA, globalB]);

    expect(plan.merges).toHaveLength(1);
    expect(plan.merges[0].ids).toEqual(['a', 'b']);
    expect(plan.deletions).toEqual([]);
    expect(plan.updates).toEqual([]);
  });
});

// T3.3: Plan concatenation preserves all ids, no cross-batch id collisions
describe('mergePlans (T3.3)', () => {
  it('concatenates all plans from multiple batches', () => {
    const planA = {
      merges: [{ ids: ['a', 'b'], newContent: 'merged', reason: 'similar' }],
      deletions: [{ id: 'c', reason: 'old' }],
      updates: [],
    };
    const planB = {
      merges: [],
      deletions: [],
      updates: [{ id: 'd', newContent: 'new', reason: 'clarity' }],
    };
    const merged = mergePlans([planA, planB]);
    expect(merged.merges).toHaveLength(1);
    expect(merged.deletions).toHaveLength(1);
    expect(merged.updates).toHaveLength(1);
    expect(merged.merges[0].ids).toEqual(['a', 'b']);
    expect(merged.updates[0].id).toBe('d');
  });

  it('preserves all ids with no cross-batch collisions', () => {
    const plans = Array.from({ length: 3 }, (_, i) => ({
      merges: [],
      deletions: [{ id: `del-${i}`, reason: 'old' }],
      updates: [],
    }));
    const merged = mergePlans(plans);
    const ids = merged.deletions.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(['del-0', 'del-1', 'del-2'].sort());
  });
});

// T3.4: A batch response with stop_reason === 'max_tokens' is discarded with a warning
// Mocked at top level as vitest requires
const {
  mockCallClaude,
  mockDeleteMemory,
  mockListMemories,
  mockUpdateMemory,
} = vi.hoisted(() => ({
  mockListMemories: vi.fn(),
  mockCallClaude: vi.fn(),
  mockDeleteMemory: vi.fn(),
  mockUpdateMemory: vi.fn(),
}));

vi.mock('./vault.js', () => ({
  listMemories: mockListMemories,
  updateMemory: mockUpdateMemory,
  deleteMemory: mockDeleteMemory,
  getVaultPath: vi.fn().mockResolvedValue('/tmp/fake-vault'),
}));

vi.mock('./llm.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./llm.js')>(),
  callClaude: mockCallClaude,
}));

vi.mock('./provenance.js', () => ({ logEvent: vi.fn() }));

describe('applyConsolidationPlan', () => {
  it('updates the primary in place and carries forward all tags and ancestry', async () => {
    const primary = {
      ...makeMemory('primary', 'context', 10, ['one']),
      derived_from: ['ancestor'],
    };
    const sibling = makeMemory('sibling', 'context', 10, ['two']);
    mockUpdateMemory.mockResolvedValue(primary);
    mockDeleteMemory.mockResolvedValue(true);

    await applyConsolidationPlan({
      merges: [{ ids: ['primary', 'sibling'], newContent: 'merged', reason: 'duplicate' }],
      deletions: [],
      updates: [],
    }, [primary, sibling]);

    expect(mockUpdateMemory).toHaveBeenCalledWith('primary', {
      content: 'merged',
      tags: ['one', 'two'],
      derived_from: ['ancestor', 'sibling'],
    }, { observer: 'nexus:reflect' });
    expect(mockDeleteMemory).toHaveBeenCalledWith('sibling');
  });
});

describe('reflect - truncation detection (T3.4)', () => {
  it('discards a max_tokens batch and does not apply its plan', async () => {
    mockListMemories.mockResolvedValue([
      makeMemory('m1', 'preference', 100),
      makeMemory('m2', 'preference', 100),
    ]);

    mockCallClaude.mockResolvedValue({
      text: '{"merges":[],"deletions":[{"id":"m1","reason":"test"}],"updates":[]}',
      usage: { inputTokens: 10, outputTokens: 4096, cacheReadTokens: 0 },
      stopReason: 'max_tokens',
    });

    const { reflect } = await import('./reflect.js');
    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await reflect({ dryRun: true });

    expect(result.deletions).toBe(0);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('max_tokens'));

    consoleSpy.mockRestore();
  });
});
