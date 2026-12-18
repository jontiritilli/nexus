import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Memory } from './vault.js';
import { memoryRevision } from './revision.js';
import { fullRescanDue, readReflectState, reflectStatePath, selectDirty, writeReflectState } from './reflect-state.js';

const { mockListMemories, mockCallClaude, mockApplyLifecycleOp, vaultRef } = vi.hoisted(() => ({
  mockListMemories: vi.fn(),
  mockCallClaude: vi.fn(),
  mockApplyLifecycleOp: vi.fn(),
  vaultRef: { path: '' },
}));

vi.mock('./lifecycle.js', () => ({ applyLifecycleOp: mockApplyLifecycleOp }));
vi.mock('./vault.js', () => ({
  listMemories: mockListMemories,
  getVaultPath: vi.fn(async () => vaultRef.path),
}));
vi.mock('./llm.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./llm.js')>(),
  callClaude: mockCallClaude,
}));
vi.mock('./provenance.js', () => ({ logEvent: vi.fn() }));

import { reflect, selectReviewSet } from './reflect.js';

function memory(id: string, content = `fact ${id}`, overrides: Partial<Memory> = {}): Memory {
  return {
    id, type: 'context', tier: 'global', project: '', tags: [], created: '2026-01-01T00:00:00.000Z',
    last_accessed: '', last_decayed: '', access_count: 0, confidence: 1, weight: 0.5, content,
    filePath: `/fake/${id}.md`, schema_version: 1, canonical_project_id: '', summary: content,
    status: 'active', supersedes: [], observed_at: '', evidence_refs: [], sensitivity: 'normal',
    injection_policy: 'automatic', ...overrides,
  };
}

const cleanAnswer = (inputTokens = 100, outputTokens = 10) => ({
  text: JSON.stringify({ merges: [], deletions: [], updates: [], conflicts: [] }),
  usage: { inputTokens, outputTokens, cacheReadTokens: 0 },
  stopReason: 'end_turn',
});

/** Embeddings stand-in: neighbors come back in the order the test lists them. */
function fakeDeps(order: string[] | ((id: string) => string[])) {
  return {
    embed: vi.fn(async (text: string) => [text.length]),
    searchSimilar: vi.fn(async (_vault: string, vector: number[], _opts?: Record<string, unknown>) => {
      const query = vector[0];
      const ids = typeof order === 'function' ? order(String(query)) : order;
      return ids.map((id, index) => ({ id, score: 1 - index * 0.01, filePath: '' }));
    }),
  };
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nexus-reflect-state-'));
  vaultRef.path = root;
  mockListMemories.mockReset();
  mockCallClaude.mockReset();
  mockApplyLifecycleOp.mockReset();
  mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'op', outcome: 'merged' });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const quiet = { log: () => {}, warn: () => {} };

describe('reflect state file', () => {
  it('treats a missing file as no state and round-trips a written one', async () => {
    expect(await readReflectState(root)).toBeNull();
    await writeReflectState(root, { version: 1, revisions: { a: 'r1' }, lastFullAt: '2026-01-01T00:00:00.000Z' });
    expect(await readReflectState(root)).toEqual({ version: 1, revisions: { a: 'r1' }, lastFullAt: '2026-01-01T00:00:00.000Z' });
  });

  it('treats corrupt content as missing, and a following pass is full and rewrites the file', async () => {
    await mkdir(join(root, '_provenance'), { recursive: true });
    for (const bad of ['{not json', '[]', 'null', JSON.stringify({ version: 2, revisions: {} }), JSON.stringify({ version: 1, revisions: [] })]) {
      await writeFile(reflectStatePath(root), bad, 'utf-8');
      expect(await readReflectState(root)).toBeNull();
    }
    await writeFile(reflectStatePath(root), '{not json', 'utf-8');
    mockListMemories.mockResolvedValue([memory('a'), memory('b')]);
    mockCallClaude.mockResolvedValue(cleanAnswer());
    const result = await reflect({ incremental: true, ...quiet });
    expect(result).toMatchObject({ mode: 'full', batches: 1, reviewed: 2 });
    expect((await readReflectState(root))?.revisions).toEqual({ a: memoryRevision(memory('a')), b: memoryRevision(memory('b')) });
  });

  it('writes no stray temp files', async () => {
    await writeReflectState(root, { version: 1, revisions: {} });
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(join(root, '_provenance'))).toEqual(['reflect-state.json']);
  });
});

describe('dirty detection', () => {
  it('selects new memories and memories whose revision changed, not the rest', () => {
    const a = memory('a');
    const b = memory('b');
    const state = { version: 1 as const, revisions: { a: memoryRevision(a), b: memoryRevision(b) } };
    const edited = memory('b', 'rewritten');
    const fresh = memory('c');
    expect(selectDirty([a, edited, fresh], state, memoryRevision).map((m) => m.id)).toEqual(['b', 'c']);
    expect(selectDirty([a, b], null, memoryRevision).map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('ignores access counts and weight, which change on every read', () => {
    const a = memory('a');
    const state = { version: 1 as const, revisions: { a: memoryRevision(a) } };
    expect(selectDirty([{ ...a, access_count: 9, weight: 0.9 }], state, memoryRevision)).toEqual([]);
  });
});

describe('neighbor selection', () => {
  const group = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => memory(id));

  it('adds the three nearest unchanged memories of the same scope and type, never farther ones', async () => {
    const deps = fakeDeps(['a', 'e', 'c', 'f', 'b', 'd']);
    const { selected, fallbackGroups } = await selectReviewSet(group, [group[0]], root, deps);
    expect(selected.map((m) => m.id).sort()).toEqual(['a', 'c', 'e', 'f']);
    expect(fallbackGroups).toBe(0);
  });

  it('skips neighbors that are themselves changed (they are already in) and other scopes or types', async () => {
    const other = memory('x', 'fact x', { type: 'preference' as any });
    const project = memory('p', 'fact p', { tier: 'project', project: 'orbit', canonical_project_id: 'orbit' });
    const all = [...group, other, project];
    const deps = fakeDeps(['x', 'p', 'b', 'c', 'd', 'e']);
    const { selected } = await selectReviewSet(all, [group[0], group[1]], root, deps);
    expect(selected.map((m) => m.id).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    const call = deps.searchSimilar.mock.calls[0][2];
    expect(call).toMatchObject({ type: 'context', tier: 'global', visibility: 'automatic' });
  });

  it('keeps scopes apart: a changed project memory pulls only that project', async () => {
    const mine = [1, 2, 3, 4].map((n) => memory(`m${n}`, `m${n}`, { tier: 'project', project: 'orbit', canonical_project_id: 'orbit' }));
    const theirs = [1, 2].map((n) => memory(`t${n}`, `t${n}`, { tier: 'project', project: 'other', canonical_project_id: 'other' }));
    const deps = fakeDeps(['t1', 't2', 'm2', 'm3', 'm4']);
    const { selected } = await selectReviewSet([...mine, ...theirs], [mine[0]], root, deps);
    expect(selected.map((m) => m.id).sort()).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(deps.searchSimilar.mock.calls[0][2]).toMatchObject({ tier: 'project', project: 'orbit' });
  });

  it('sends the whole group when the embedder throws', async () => {
    const deps = { embed: vi.fn(async () => { throw new Error('no model'); }), searchSimilar: vi.fn() };
    const { selected, fallbackGroups } = await selectReviewSet(group, [group[0]], root, deps as any);
    expect(selected).toHaveLength(6);
    expect(fallbackGroups).toBe(1);
  });

  it('sends the whole group when the index returns nothing (no vector table)', async () => {
    const deps = fakeDeps([]);
    const { selected, fallbackGroups } = await selectReviewSet(group, [group[2]], root, deps);
    expect(selected).toHaveLength(6);
    expect(fallbackGroups).toBe(1);
  });

  it('does not search when a group has nothing unchanged to compare against', async () => {
    const deps = fakeDeps(['a']);
    const { selected } = await selectReviewSet(group, group, root, deps);
    expect(selected).toHaveLength(6);
    expect(deps.searchSimilar).not.toHaveBeenCalled();
  });
});

describe('incremental reflect', () => {
  const vault = () => ['a', 'b', 'c', 'd', 'e'].map((id) => memory(id));

  it('a second pass on an unchanged vault makes no model calls', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(cleanAnswer());
    const first = await reflect({ incremental: true, ...quiet });
    expect(first).toMatchObject({ mode: 'full', batches: 1, failedBatches: 0 });
    expect(mockCallClaude).toHaveBeenCalledTimes(1);

    const second = await reflect({ incremental: true, deps: fakeDeps(['a']), ...quiet });
    expect(second).toMatchObject({ mode: 'incremental', batches: 0, failedBatches: 0, reviewed: 0, usage: { inputTokens: 0, outputTokens: 0 } });
    expect(mockCallClaude).toHaveBeenCalledTimes(1);
  });

  it('sends a changed memory with its nearest neighbors only', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(cleanAnswer());
    await reflect({ incremental: true, ...quiet });
    mockCallClaude.mockClear();

    const edited = vault().map((m) => (m.id === 'c' ? memory('c', 'c has been rewritten') : m));
    mockListMemories.mockResolvedValue(edited);
    const result = await reflect({ incremental: true, deps: fakeDeps(['c', 'e', 'a', 'b', 'd']), ...quiet });
    expect(result).toMatchObject({ mode: 'incremental', batches: 1, reviewed: 4 });
    const prompt = mockCallClaude.mock.calls[0][0].prompt as string;
    const ids = [...prompt.matchAll(/^ID: (\S+)$/gm)].map((m) => m[1]).sort();
    expect(ids).toEqual(['a', 'c', 'e', 'b'].sort());
    expect(prompt).not.toContain('ID: d');

    // The edit is now recorded: a third pass is silent.
    mockCallClaude.mockClear();
    await reflect({ incremental: true, deps: fakeDeps(['c']), ...quiet });
    expect(mockCallClaude).not.toHaveBeenCalled();
  });

  it('falls back to the whole group when embeddings are unavailable', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(cleanAnswer());
    await reflect({ incremental: true, ...quiet });
    mockCallClaude.mockClear();
    mockListMemories.mockResolvedValue(vault().map((m) => (m.id === 'a' ? memory('a', 'changed') : m)));
    const result = await reflect({ incremental: true, deps: fakeDeps([]), ...quiet });
    expect(result.reviewed).toBe(5);
    expect(mockCallClaude).toHaveBeenCalledTimes(1);
  });

  it('manual (non-incremental) reflect reviews everything even with state present', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(cleanAnswer());
    await reflect({ incremental: true, ...quiet });
    mockCallClaude.mockClear();
    const result = await reflect({ ...quiet });
    expect(result).toMatchObject({ mode: 'full', reviewed: 5, batches: 1 });
    expect(mockCallClaude).toHaveBeenCalledTimes(1);
  });

  it('a dry run records nothing', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(cleanAnswer());
    await reflect({ dryRun: true, ...quiet });
    expect(await readReflectState(root)).toBeNull();
  });

  it('records the full-pass time only for an unfiltered, fully answered full pass', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(cleanAnswer());
    await reflect({ type: 'context', nowMs: Date.parse('2026-02-01T00:00:00.000Z'), ...quiet });
    expect((await readReflectState(root))?.lastFullAt).toBeUndefined();
    await reflect({ nowMs: Date.parse('2026-02-01T00:00:00.000Z'), ...quiet });
    expect((await readReflectState(root))?.lastFullAt).toBe('2026-02-01T00:00:00.000Z');
    await reflect({ incremental: true, nowMs: Date.parse('2026-03-01T00:00:00.000Z'), ...quiet });
    expect((await readReflectState(root))?.lastFullAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('records the post-apply revision of a memory the pass rewrote, so its own edit is not re-reviewed', async () => {
    const before = vault();
    mockListMemories.mockResolvedValue(before);
    mockCallClaude.mockResolvedValue({
      ...cleanAnswer(),
      text: JSON.stringify({ merges: [], deletions: [], updates: [{ id: 'a', newContent: 'a, clearer', reason: 'clarity' }], conflicts: [] }),
    });
    mockApplyLifecycleOp.mockImplementation(async () => {
      mockListMemories.mockResolvedValue(before.map((m) => (m.id === 'a' ? memory('a', 'a, clearer') : m)));
      return { status: 'applied', opId: 'op', outcome: 'updated' };
    });
    await reflect({ incremental: true, ...quiet });
    expect((await readReflectState(root))?.revisions.a).toBe(memoryRevision(memory('a', 'a, clearer')));
  });
});

describe('held rewrites and Part 2 state (D15)', () => {
  const rewriteAnswer = {
    ...cleanAnswer(),
    text: JSON.stringify({ merges: [], deletions: [], updates: [{ id: 'a', newContent: 'a, clearer', reason: 'clarity' }], conflicts: [] }),
  };
  const vault = () => ['a', 'b', 'c'].map((id) => memory(id));

  it('a conservative pass reports the held rewrite and writes none', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(rewriteAnswer);
    const result = await reflect({ incremental: true, actor: 'dream', conservative: true, ...quiet });
    expect(result).toMatchObject({ updates: 1, heldUpdates: 1, flagged: 0 });
    expect(mockApplyLifecycleOp).not.toHaveBeenCalled();
  });

  it('a held rewrite counts as reviewed: an unchanged vault produces no further proposals', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(rewriteAnswer);
    await reflect({ incremental: true, actor: 'dream', conservative: true, ...quiet });
    expect((await readReflectState(root))?.revisions.a).toBe(memoryRevision(memory('a')));

    const second = await reflect({ incremental: true, actor: 'dream', conservative: false, deps: fakeDeps(['a']), ...quiet });
    expect(second).toMatchObject({ mode: 'incremental', batches: 0, reviewed: 0 });
    expect(mockCallClaude).toHaveBeenCalledTimes(1);
    expect(mockApplyLifecycleOp).not.toHaveBeenCalled();
  });

  it('the second pass writes the rewrite when it reviews the memory again (full rescan)', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(rewriteAnswer);
    await reflect({ incremental: true, actor: 'dream', conservative: true, ...quiet });
    expect(mockApplyLifecycleOp).not.toHaveBeenCalled();

    const second = await reflect({ incremental: false, actor: 'dream', conservative: false, ...quiet });
    expect(second).toMatchObject({ mode: 'full', heldUpdates: 0 });
    expect(mockApplyLifecycleOp).toHaveBeenCalledTimes(1);
    expect(mockApplyLifecycleOp.mock.calls[0][0]).toMatchObject({ type: 'update', id: 'a', patch: { content: 'a, clearer' } });
  });

  it('a changed memory is reviewed again and its rewrite is written', async () => {
    mockListMemories.mockResolvedValue(vault());
    mockCallClaude.mockResolvedValue(rewriteAnswer);
    await reflect({ incremental: true, actor: 'dream', conservative: true, ...quiet });

    mockListMemories.mockResolvedValue(['a', 'b', 'c'].map((id) => memory(id, id === 'a' ? 'fact a, edited' : undefined)));
    await reflect({ incremental: true, actor: 'dream', conservative: false, deps: fakeDeps(['b']), ...quiet });
    expect(mockCallClaude).toHaveBeenCalledTimes(2);
    expect(mockApplyLifecycleOp.mock.calls.map(([op]) => op.type)).toEqual(['update']);
  });
});

describe('flagged conflicts (D16)', () => {
  const tie = () => ['a', 'b'].map((id) => memory(id, `pet ${id}`, { valid_from: '2025-01-01T00:00:00.000Z', observed_at: '2025-01-01T00:00:00.000Z' }));
  const conflictAnswer = {
    ...cleanAnswer(),
    text: JSON.stringify({ merges: [], deletions: [], updates: [], conflicts: [{ ids: ['a', 'b'], reason: 'different pets' }] }),
  };

  it('reports the flagged pair in the result and sends a flag, never a contest', async () => {
    mockListMemories.mockResolvedValue(tie());
    mockCallClaude.mockResolvedValue(conflictAnswer);
    mockApplyLifecycleOp.mockResolvedValue({ status: 'applied', opId: 'flag-1', outcome: 'flagged' });
    const result = await reflect({ actor: 'dream', conservative: true, ...quiet });
    expect(result).toMatchObject({ conflicts: 1, flagged: 1, flags: [{ ids: ['a', 'b'] }] });
    expect(mockApplyLifecycleOp.mock.calls.map(([op]) => op.type)).toEqual(['flag']);
  });
});

describe('failed batches are retried (D13)', () => {
  it('records only memories in answered batches and retries the rest next pass', async () => {
    // Two scopes, so two batches: contexts answer, preferences fail.
    const contexts = ['a', 'b'].map((id) => memory(id));
    const prefs = ['p', 'q'].map((id) => memory(id, `pref ${id}`, { type: 'preference' as any }));
    mockListMemories.mockResolvedValue([...contexts, ...prefs]);
    mockCallClaude.mockImplementation(async ({ prompt }: { prompt: string }) => (prompt.includes('ID: p') ? null : cleanAnswer()));

    const first = await reflect({ incremental: true, ...quiet });
    expect(first).toMatchObject({ batches: 2, failedBatches: 1 });
    const state = await readReflectState(root);
    expect(Object.keys(state?.revisions ?? {}).sort()).toEqual(['a', 'b']);
    expect(state?.lastFullAt).toBeUndefined();

    mockCallClaude.mockClear();
    mockCallClaude.mockResolvedValue(cleanAnswer());
    const second = await reflect({ incremental: true, deps: fakeDeps(['p', 'q']), ...quiet });
    expect(second).toMatchObject({ mode: 'incremental', batches: 1, failedBatches: 0 });
    const prompt = mockCallClaude.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('ID: p');
    expect(prompt).not.toContain('ID: a');
  });

  it('retries truncated and unparseable batches too', async () => {
    mockListMemories.mockResolvedValue([memory('a')]);
    mockCallClaude.mockResolvedValueOnce({ ...cleanAnswer(), stopReason: 'max_tokens' });
    expect(await reflect({ incremental: true, ...quiet })).toMatchObject({ failedBatches: 1 });
    mockCallClaude.mockResolvedValueOnce({ ...cleanAnswer(), text: 'not json' });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await reflect({ incremental: true, ...quiet })).toMatchObject({ failedBatches: 1 });
    errors.mockRestore();
    expect((await readReflectState(root))?.revisions).toEqual({});
    mockCallClaude.mockResolvedValue(cleanAnswer());
    expect(await reflect({ incremental: true, ...quiet })).toMatchObject({ failedBatches: 0, reviewed: 1 });
    expect(Object.keys((await readReflectState(root))?.revisions ?? {})).toEqual(['a']);
  });
});

describe('token totals (D14)', () => {
  it('sums input and output tokens across batches, including truncated ones', async () => {
    const contexts = [memory('a')];
    const prefs = [memory('p', 'pref', { type: 'preference' as any })];
    const facts = [memory('f', 'fact', { type: 'pattern' as any })];
    mockListMemories.mockResolvedValue([...contexts, ...prefs, ...facts]);
    mockCallClaude
      .mockResolvedValueOnce(cleanAnswer(1000, 50))
      .mockResolvedValueOnce({ ...cleanAnswer(2000, 80), stopReason: 'max_tokens' })
      .mockResolvedValueOnce(cleanAnswer(300, 5));
    const result = await reflect({ ...quiet });
    expect(result.batches).toBe(3);
    expect(result.usage).toEqual({ inputTokens: 3300, outputTokens: 135 });
  });
});

describe('fullRescanDue', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z');
  const state = (lastFullAt?: string) => ({ version: 1 as const, revisions: {}, ...(lastFullAt ? { lastFullAt } : {}) });

  it('is due past the limit and not before it', () => {
    expect(fullRescanDue(state('2026-11-02T00:00:00.000Z'), 30, now)).toBe(false);
    expect(fullRescanDue(state('2026-10-30T00:00:00.000Z'), 30, now)).toBe(true);
  });

  it('is due when no full pass was ever recorded, unless the gate is off', () => {
    expect(fullRescanDue(null, 30, now)).toBe(true);
    expect(fullRescanDue(state(), 30, now)).toBe(true);
  });

  it('0 means never, however old', () => {
    expect(fullRescanDue(state('2020-01-01T00:00:00.000Z'), 0, now)).toBe(false);
    expect(fullRescanDue(null, 0, now)).toBe(false);
  });
});

it('persists a readable JSON file', async () => {
  mockListMemories.mockResolvedValue([memory('a')]);
  mockCallClaude.mockResolvedValue(cleanAnswer());
  await reflect({ ...quiet });
  expect(JSON.parse(await readFile(reflectStatePath(root), 'utf-8'))).toMatchObject({ version: 1, revisions: { a: expect.any(String) } });
});
