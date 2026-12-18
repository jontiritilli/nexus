import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import {
  applyConsolidationPlan,
  groupByScopeAndType,
  groupByType,
  packBatches,
  mergePlans,
  validatePlan,
} from './reflect.js';
import { memoryRevision } from './revision.js';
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
  mockApplyLifecycleOp,
  vaultRef,
} = vi.hoisted(() => ({
  // Reflect records its state under the vault: keep that out of /tmp/fake-vault.
  vaultRef: { path: '' },
  mockListMemories: vi.fn(),
  mockCallClaude: vi.fn(),
  mockDeleteMemory: vi.fn(),
  mockUpdateMemory: vi.fn(),
  mockApplyLifecycleOp: vi.fn(),
}));

beforeAll(() => { vaultRef.path = mkdtempSync(joinPath(tmpdir(), 'nexus-reflect-test-')); });

vi.mock('./lifecycle.js', () => ({ applyLifecycleOp: mockApplyLifecycleOp }));

vi.mock('./vault.js', () => ({
  listMemories: mockListMemories,
  updateMemory: mockUpdateMemory,
  deleteMemory: mockDeleteMemory,
  getVaultPath: vi.fn().mockImplementation(async () => vaultRef.path),
}));

vi.mock('./llm.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./llm.js')>(),
  callClaude: mockCallClaude,
}));

vi.mock('./provenance.js', () => ({ logEvent: vi.fn() }));

describe('applyConsolidationPlan', () => {
  const opsOf = () => mockApplyLifecycleOp.mock.calls.map(([op]) => op);

  beforeEach(() => {
    mockApplyLifecycleOp.mockReset();
    mockDeleteMemory.mockReset();
    mockUpdateMemory.mockReset();
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-1', outcome: 'merged' });
  });

  it('merges through the lifecycle module with the proposal revisions and never hard deletes', async () => {
    const primary = { ...makeMemory('primary', 'context', 10, ['one']), derived_from: ['ancestor'] };
    const sibling = makeMemory('sibling', 'context', 10, ['two']);

    const summary = await applyConsolidationPlan({
      merges: [{ ids: ['primary', 'sibling'], newContent: 'merged', reason: 'duplicate' }],
      deletions: [],
      updates: [],
    }, [primary, sibling], { log: () => {} });

    expect(summary.merged).toBe(1);
    expect(opsOf()).toEqual([expect.objectContaining({
      type: 'merge',
      ids: ['primary', 'sibling'],
      content: 'merged',
      reason: 'duplicate',
      expectRevisions: { primary: memoryRevision(primary), sibling: memoryRevision(sibling) },
    })]);
    expect(mockApplyLifecycleOp.mock.calls[0][1]).toMatchObject({ actor: 'reflect', observer: 'nexus:reflect' });
    expect(mockDeleteMemory).not.toHaveBeenCalled();
    expect(mockUpdateMemory).not.toHaveBeenCalled();
  });

  it('turns proposed deletions into contests, because a model belief is not disproof (D1)', async () => {
    const target = makeMemory('old', 'context', 10);
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-2', outcome: 'contested' });

    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [{ id: 'old', reason: 'looks outdated' }],
      updates: [],
    }, [target], { log: () => {} });

    expect(summary.contested).toBe(1);
    expect(opsOf()).toEqual([expect.objectContaining({
      type: 'contest',
      id: 'old',
      reason: expect.stringContaining('looks outdated'),
      expectRevision: memoryRevision(target),
    })]);
    expect(mockDeleteMemory).not.toHaveBeenCalled();
  });

  it('holds merges back in a conservative pass and flags conflicts, contesting neither side', async () => {
    const a = { ...makeMemory('a', 'context', 10), level: 'explicit' as const, observer: 'claude-code:mcp' };
    const b = { ...makeMemory('b', 'context', 10), level: 'deductive' as const, observer: 'claude-code:extract' };
    const c = makeMemory('c', 'context', 10);
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-3', outcome: 'flagged' });

    const summary = await applyConsolidationPlan({
      merges: [{ ids: ['a', 'c'], newContent: 'merged', reason: 'same fact' }],
      deletions: [],
      updates: [],
      conflicts: [{ ids: ['a', 'b'], reason: 'different employers' }],
    }, [a, b, c], { actor: 'dream', conservative: true, log: () => {} });

    expect(summary.held).toBe(1);
    expect(summary.contested).toBe(0);
    expect(summary.flagged).toBe(1);
    expect(opsOf().map((op) => op.type)).toEqual(['flag']);
  });

  it('resolves a conflict by trust order: the loser is superseded by the winner', async () => {
    const user = { ...makeMemory('user', 'context', 10), observer: 'claude-code:mcp' };
    const inferred = { ...makeMemory('inferred', 'context', 10), level: 'deductive' as const, observer: 'claude-code:extract' };
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-4', outcome: 'superseded' });

    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [],
      updates: [],
      conflicts: [{ ids: ['inferred', 'user'], reason: 'different values' }],
    }, [user, inferred], { log: () => {} });

    expect(summary.superseded).toBe(1);
    expect(opsOf()).toEqual([expect.objectContaining({
      type: 'supersede',
      predecessorId: 'inferred',
      successorId: 'user',
    })]);
  });

  it('counts a dropped op without applying it', async () => {
    const target = makeMemory('stale', 'context', 10);
    mockApplyLifecycleOp.mockResolvedValue({ status: 'dropped', opId: 'op-5', reason: 'stale', detail: 'changed since proposed' });
    const lines: string[] = [];

    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [],
      updates: [{ id: 'stale', newContent: 'rewrite', reason: 'clarity' }],
    }, [target], { log: (line) => lines.push(line) });

    expect(summary.dropped).toBe(1);
    expect(summary.updated).toBe(0);
    expect(lines.join('\n')).toContain('changed since proposed');
  });
});

describe('first-pass safety: held rewrites and flagged conflicts (D15, D16)', () => {
  const opsOf = () => mockApplyLifecycleOp.mock.calls.map(([op]) => op);
  const tieA = { ...makeMemory('tie-a', 'context', 10), observed_at: '2025-01-01T00:00:00.000Z', valid_from: '2025-01-01T00:00:00.000Z' };
  const tieB = { ...makeMemory('tie-b', 'context', 10), observed_at: '2025-01-01T00:00:00.000Z', valid_from: '2025-01-01T00:00:00.000Z' };

  beforeEach(() => {
    mockApplyLifecycleOp.mockReset();
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-x', outcome: 'updated' });
  });

  it('a conservative pass writes no content rewrites and counts them as held', async () => {
    const a = makeMemory('a', 'context', 10);
    const lines: string[] = [];
    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [],
      updates: [
        { id: 'a', newContent: 'clearer', reason: 'clarity' },
      ],
    }, [a], { actor: 'dream', conservative: true, log: (line) => lines.push(line) });

    expect(summary.heldUpdates).toBe(1);
    expect(summary.updated).toBe(0);
    expect(opsOf()).toEqual([]);
    expect(lines.join('\n')).toContain('Held rewrite of a');
  });

  it('a conservative pass still holds merges and rewrites together, and writes nothing', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((id) => makeMemory(id, 'context', 10));
    const summary = await applyConsolidationPlan({
      merges: [{ ids: ['a', 'b'], newContent: 'm', reason: 'same' }],
      deletions: [],
      updates: [{ id: 'c', newContent: 'clearer', reason: 'clarity' }],
    }, [a, b, c], { actor: 'dream', conservative: true, log: () => {} });
    expect(summary).toMatchObject({ held: 1, heldUpdates: 1, merged: 0, updated: 0 });
    expect(opsOf()).toEqual([]);
  });

  it('a later pass applies the rewrite', async () => {
    const a = makeMemory('a', 'context', 10);
    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [],
      updates: [{ id: 'a', newContent: 'clearer', reason: 'clarity' }],
    }, [a], { actor: 'dream', conservative: false, log: () => {} });
    expect(summary).toMatchObject({ updated: 1, heldUpdates: 0 });
    expect(opsOf()).toEqual([expect.objectContaining({ type: 'update', id: 'a', patch: { content: 'clearer' } })]);
  });

  it('a single-record removal proposal is still contested, also on the conservative pass (D17)', async () => {
    const a = makeMemory('a', 'context', 10);
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-c', outcome: 'contested' });
    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [{ id: 'a', reason: 'outdated' }],
      updates: [],
    }, [a], { actor: 'dream', conservative: true, log: () => {} });
    expect(summary.contested).toBe(1);
    expect(opsOf()).toEqual([expect.objectContaining({ type: 'contest', id: 'a' })]);
  });

  it('flags a conflict with no winner and contests neither record', async () => {
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'flag-1', outcome: 'flagged' });
    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [],
      updates: [],
      conflicts: [{ ids: ['tie-b', 'tie-a'], reason: 'different pets' }],
    }, [tieA, tieB], { log: () => {} });

    expect(summary).toMatchObject({ flagged: 1, contested: 0, superseded: 0 });
    expect(opsOf()).toEqual([expect.objectContaining({
      type: 'flag',
      ids: expect.arrayContaining(['tie-a', 'tie-b']),
      reason: expect.stringContaining('same trust rank'),
      detail: 'different pets',
      expectRevisions: { 'tie-a': memoryRevision(tieA), 'tie-b': memoryRevision(tieB) },
    })]);
    expect(opsOf().some((op) => op.type === 'contest')).toBe(false);
    expect(summary.flags).toEqual([{ ids: ['tie-a', 'tie-b'], reason: expect.stringContaining('same trust rank') }]);
  });

  it('flags a no-winner conflict on the conservative pass too', async () => {
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'flag-2', outcome: 'flagged' });
    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [],
      updates: [],
      conflicts: [{ ids: ['tie-a', 'tie-b'], reason: 'different pets' }],
    }, [tieA, tieB], { actor: 'dream', conservative: true, log: () => {} });
    expect(summary).toMatchObject({ flagged: 1, contested: 0 });
    expect(opsOf().map((op) => op.type)).toEqual(['flag']);
  });

  it('lists an already flagged pair without counting it as a new flag', async () => {
    mockApplyLifecycleOp.mockResolvedValue({ status: 'duplicate', opId: 'flag-1' });
    const lines: string[] = [];
    const summary = await applyConsolidationPlan({
      merges: [],
      deletions: [],
      updates: [],
      conflicts: [{ ids: ['tie-a', 'tie-b'], reason: 'different pets' }],
    }, [tieA, tieB], { log: (line) => lines.push(line) });
    expect(summary.flagged).toBe(0);
    expect(summary.flags).toHaveLength(1);
    expect(lines.join('\n')).toContain('already flagged');
  });

  it('leaves winner cases unchanged when not conservative: trust still supersedes; the conservative pass flags instead of contesting', async () => {
    const user = { ...makeMemory('user', 'context', 10), observer: 'claude-code:mcp' };
    const inferred = { ...makeMemory('inferred', 'context', 10), level: 'deductive' as const, observer: 'claude-code:extract' };
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-w', outcome: 'superseded' });
    await applyConsolidationPlan({
      merges: [], deletions: [], updates: [],
      conflicts: [{ ids: ['inferred', 'user'], reason: 'different values' }],
    }, [user, inferred], { log: () => {} });
    expect(opsOf().map((op) => op.type)).toEqual(['supersede']);

    // On the conservative pass a winner is not applied: the pair is flagged and both stay active.
    mockApplyLifecycleOp.mockClear();
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-w2', outcome: 'flagged' });
    const held = await applyConsolidationPlan({
      merges: [], deletions: [], updates: [],
      conflicts: [{ ids: ['inferred', 'user'], reason: 'different values' }],
    }, [user, inferred], { actor: 'dream', conservative: true, log: () => {} });
    expect(opsOf().map((op) => op.type)).toEqual(['flag']);
    expect(opsOf()[0].reason).toContain('a winner exists');
    expect(held).toMatchObject({ flagged: 1, contested: 0, superseded: 0 });
  });
});

describe('reflect - no confirmation prompt (D8)', () => {
  it('applies a plan without asking, and --dry-run previews only', async () => {
    mockListMemories.mockResolvedValue([
      makeMemory('m1', 'preference', 100),
      makeMemory('m2', 'preference', 100),
    ]);
    mockCallClaude.mockResolvedValue({
      text: JSON.stringify({ merges: [{ ids: ['m1', 'm2'], newContent: 'both', reason: 'same' }], deletions: [], updates: [], conflicts: [] }),
      usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0 },
      stopReason: 'end_turn',
    });
    mockApplyLifecycleOp.mockReset();
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op-6', outcome: 'merged' });
    const { reflect } = await import('./reflect.js');
    const lines: string[] = [];

    const preview = await reflect({ dryRun: true, log: (line) => lines.push(line) });
    expect(preview.merges).toBe(1);
    expect(mockApplyLifecycleOp).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('[dry-run]');

    const live = await reflect({ log: (line) => lines.push(line) });
    expect(live).toMatchObject({ merges: 1, skipped: false });
    expect(mockApplyLifecycleOp).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).not.toMatch(/\[y\/N\]|Aborted/);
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
