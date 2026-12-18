import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { checkDreamGate, DEFAULT_DREAM_CONFIG, readDreamRuns, runDream } from './dream.js';
import { invalidateCache } from './vault.js';

const roots: string[] = [];
let previousVaultPath: string | undefined;

afterEach(async () => {
  invalidateCache();
  if (previousVaultPath === undefined) delete process.env.NEXUS_VAULT_PATH;
  else process.env.NEXUS_VAULT_PATH = previousVaultPath;
  previousVaultPath = undefined;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-dream-'));
  roots.push(root);
  previousVaultPath = process.env.NEXUS_VAULT_PATH;
  process.env.NEXUS_VAULT_PATH = root;
  return root;
}

async function writeEvents(root: string, count: number, ts: string): Promise<void> {
  await mkdir(join(root, '_provenance'), { recursive: true });
  const lines = Array.from({ length: count }, (_, index) => JSON.stringify({ ts, memory_id: `m-${index}`, event: 'edited' }));
  await writeFile(join(root, '_provenance', 'events.jsonl'), lines.join('\n') + '\n', 'utf-8');
}

const nowMs = Date.parse('2026-11-13T12:00:00.000Z');

/** Keep a dream test off the network: the lifecycle steps are stubbed to do nothing. */
function noLifecycle() {
  return {
    recoverInterruptedDeletes: vi.fn(async () => ({ abandoned: [], completed: [] })),
    purgeRemovedBeforeImages: vi.fn(async () => ({ purged: [] })),
    reflect: vi.fn(async (_opts?: { actor?: string; conservative?: boolean }) => ({ merges: 0, deletions: 0, updates: 0, conflicts: 0, skipped: false })),
  };
}
const idleMetrics = vi.fn(async () => [{ ts: '2026-11-13T10:00:00.000Z' }] as any);

describe('checkDreamGate', () => {
  it('is due only when enabled, idle, past cooldown, and over the change threshold', async () => {
    const root = await makeRoot();
    await writeEvents(root, 25, '2026-11-13T09:00:00.000Z');

    await expect(checkDreamGate(root, DEFAULT_DREAM_CONFIG, nowMs, { readMetrics: idleMetrics }))
      .resolves.toMatchObject({ due: true, changedSinceLastRun: 25 });

    const busy = vi.fn(async () => [{ ts: '2026-11-13T11:30:00.000Z' }] as any);
    expect((await checkDreamGate(root, DEFAULT_DREAM_CONFIG, nowMs, { readMetrics: busy })).reasons)
      .toEqual(['active within the last 60 minutes']);
    expect((await checkDreamGate(root, { ...DEFAULT_DREAM_CONFIG, threshold: 30 }, nowMs, { readMetrics: idleMetrics })).reasons)
      .toEqual(['25/30 memories changed since the last run']);
    expect((await checkDreamGate(root, { ...DEFAULT_DREAM_CONFIG, enabled: false }, nowMs, { readMetrics: idleMetrics })).reasons)
      .toContain('disabled');

    await writeFile(join(root, '_provenance', 'dream-runs.jsonl'), JSON.stringify({
      id: 'dream-1', trigger: 'schedule', started_at: '2026-11-13T08:00:00.000Z', completed_at: '2026-11-13T08:01:00.000Z',
      status: 'completed', applied: 0, changes: [], pending: {}, pending_total: 0, reports: [],
    }) + '\n', 'utf-8');
    expect((await checkDreamGate(root, DEFAULT_DREAM_CONFIG, nowMs, { readMetrics: idleMetrics })).reasons)
      .toEqual(['cooldown until 2026-11-13T16:01:00.000Z']);
  });
});

describe('runDream', () => {
  it('applies safe repairs, logs field-level changes, and refuses to run concurrently', async () => {
    const root = await makeRoot();
    await mkdir(join(root, 'global', 'context'), { recursive: true });
    const created = '2026-01-01T00:00:00.000Z';
    await writeFile(join(root, 'global', 'context', 'no-summary.md'), matter.stringify('\nDurable fact without a summary.', {
      schema_version: 2, id: 'no-summary', type: 'context', tier: 'global', project: '', canonical_project_id: '',
      tags: ['dream'], created, last_accessed: created, last_decayed: created, last_validated: created, access_count: 0,
      confidence: 1, weight: 0.5, status: 'active', supersedes: [], observed_at: created, evidence_refs: [],
      sensitivity: 'normal', injection_policy: 'automatic',
    }), 'utf-8');
    await mkdir(join(root, '_migrations'), { recursive: true });
    await writeFile(join(root, '_migrations', 'dream.lock'), '{}', 'utf-8');

    const audit = { analyze: { semantic: false }, applyOptions: { rebuildAffected: vi.fn(async () => {}) } };
    await expect(runDream(root, { audit, nowMs: Date.now() })).resolves.toBeNull();
    await rm(join(root, '_migrations', 'dream.lock'));

    const run = await runDream(root, { trigger: 'schedule', audit, lifecycle: noLifecycle() });
    expect(run).toMatchObject({ status: 'completed', trigger: 'schedule', applied: 1, pending_total: 0 });
    expect(run?.changes).toEqual([{
      memory_id: 'no-summary',
      change: 'Updated',
      action_type: 'missing-summary',
      fields: [{ field: 'summary', before: 'Durable fact without a summary.', after: 'Durable fact without a summary.' }],
    }].map((change) => ({ ...change, fields: expect.any(Array) })));
    expect(await readDreamRuns(root)).toHaveLength(1);
  });
});

describe('runDream lifecycle (N7)', () => {
  const audit = { analyze: { semantic: false }, applyOptions: { rebuildAffected: vi.fn(async () => {}) } };

  it('recovers interrupted deletes and purges before-images at the start, then reflects', async () => {
    const root = await makeRoot();
    const order: string[] = [];
    const lifecycle = {
      recoverInterruptedDeletes: vi.fn(async () => { order.push('recover'); return { abandoned: ['a'], completed: ['b', 'c'] }; }),
      purgeRemovedBeforeImages: vi.fn(async () => { order.push('purge'); return { purged: ['old'] }; }),
      reflect: vi.fn(async () => { order.push('reflect'); return { merges: 1, deletions: 0, updates: 0, conflicts: 0, skipped: false }; }),
    };

    const run = await runDream(root, { trigger: 'schedule', audit, lifecycle });

    expect(order).toEqual(['recover', 'purge', 'reflect']);
    expect(run?.lifecycle).toMatchObject({
      recovered: { abandoned: 1, completed: 2 },
      purged: 1,
      reflected: true,
      reflect: { merges: 1 },
    });
  });

  it('carries held rewrites and flagged conflict pairs into the run record', async () => {
    const root = await makeRoot();
    const lifecycle = {
      ...noLifecycle(),
      reflect: vi.fn(async () => ({
        merges: 0, deletions: 0, updates: 3, conflicts: 1, skipped: false,
        heldUpdates: 3, heldMerges: 2, flagged: 1,
        flags: [{ ids: ['a', 'b'] as [string, string], reason: 'same trust rank' }],
      })),
    };
    const run = await runDream(root, { trigger: 'schedule', audit, lifecycle });
    expect(run?.lifecycle).toMatchObject({
      heldUpdates: 3,
      conflicts: [{ ids: ['a', 'b'], reason: 'same trust rank' }],
    });
    const [stored] = await readDreamRuns(root);
    expect(stored.lifecycle?.conflicts).toEqual([{ ids: ['a', 'b'], reason: 'same trust rank' }]);
  });

  it('is conservative on the first reflecting pass only, so legacy data is never removed', async () => {
    const root = await makeRoot();
    const lifecycle = noLifecycle();

    await runDream(root, { trigger: 'schedule', audit, lifecycle });
    await runDream(root, { trigger: 'schedule', audit, lifecycle });

    const modes = lifecycle.reflect.mock.calls.map(([opts]) => ({ actor: opts?.actor, conservative: opts?.conservative }));
    expect(modes).toEqual([
      { actor: 'dream', conservative: true },
      { actor: 'dream', conservative: false },
    ]);
  });

  it('stays conservative after a run where reflect never completed', async () => {
    const root = await makeRoot();
    const failing = { ...noLifecycle(), reflect: vi.fn(async () => { throw new Error('model unavailable'); }) };
    const run = await runDream(root, { trigger: 'schedule', audit, lifecycle: failing });
    expect(run).toMatchObject({ status: 'completed', lifecycle: { reflected: false, error: 'model unavailable' } });

    const next = noLifecycle();
    await runDream(root, { trigger: 'schedule', audit, lifecycle: next });
    expect(next.reflect.mock.calls[0][0]).toMatchObject({ conservative: true });
  });

  it('stays conservative after a run where model batches failed, and ends it once all batches answer', async () => {
    const root = await makeRoot();
    const partial = {
      ...noLifecycle(),
      reflect: vi.fn(async () => ({ merges: 0, deletions: 0, updates: 0, conflicts: 0, skipped: false, batches: 4, failedBatches: 4 })),
    };
    const first = await runDream(root, { trigger: 'schedule', audit, lifecycle: partial });
    expect(first?.lifecycle).toMatchObject({ reflected: false });
    expect(first?.lifecycle?.log.join('\n')).toContain('4 of 4 batch(es) failed');

    const complete = {
      ...noLifecycle(),
      reflect: vi.fn(async (_opts?: { actor?: string; conservative?: boolean }) => ({ merges: 0, deletions: 0, updates: 0, conflicts: 0, skipped: false, batches: 4, failedBatches: 0 })),
    };
    await runDream(root, { trigger: 'schedule', audit, lifecycle: complete });
    expect(complete.reflect.mock.calls[0][0]).toMatchObject({ conservative: true });

    const after = noLifecycle();
    await runDream(root, { trigger: 'schedule', audit, lifecycle: after });
    expect(after.reflect.mock.calls[0][0]).toMatchObject({ conservative: false });
  });
});

describe('runDream incremental reflect (N7 WP-G)', () => {
  const audit = { analyze: { semantic: false }, applyOptions: { rebuildAffected: vi.fn(async () => {}) } };
  const reflectStub = () => vi.fn(async (_opts?: { incremental?: boolean }) => ({
    merges: 0, deletions: 0, updates: 0, conflicts: 0, skipped: false, batches: 2, failedBatches: 0,
    mode: (_opts?.incremental ? 'incremental' : 'full') as 'full' | 'incremental',
    usage: { inputTokens: 1200, outputTokens: 80 },
  }));
  const withState = async (root: string, lastFullAt?: string) => {
    await mkdir(join(root, '_provenance'), { recursive: true });
    await writeFile(join(root, '_provenance', 'reflect-state.json'), JSON.stringify({ version: 1, revisions: {}, ...(lastFullAt ? { lastFullAt } : {}) }), 'utf-8');
  };
  const run = async (root: string, fullRescanDays?: number) => {
    const reflect = reflectStub();
    const result = await runDream(root, { trigger: 'schedule', audit, nowMs, fullRescanDays, lifecycle: { ...noLifecycle(), reflect } });
    return { reflect, result };
  };

  it('records the run token usage and whether it was a full pass', async () => {
    const root = await makeRoot();
    const { result } = await run(root, 30);
    expect(result?.lifecycle).toMatchObject({ usage: { inputTokens: 1200, outputTokens: 80 }, fullPass: true });
  });

  it('asks for an incremental pass while the last full pass is recent', async () => {
    const root = await makeRoot();
    await withState(root, '2026-11-01T00:00:00.000Z');
    const { reflect, result } = await run(root, 30);
    expect(reflect.mock.calls[0][0]).toMatchObject({ incremental: true });
    expect(result?.lifecycle).toMatchObject({ fullPass: false });
  });

  it('forces a full pass when the last one is over the limit', async () => {
    const root = await makeRoot();
    await withState(root, '2026-10-01T00:00:00.000Z');
    const { reflect } = await run(root, 30);
    expect(reflect.mock.calls[0][0]).toMatchObject({ incremental: false });
  });

  it('0 means never force a full pass', async () => {
    const root = await makeRoot();
    await withState(root, '2020-01-01T00:00:00.000Z');
    const { reflect } = await run(root, 0);
    expect(reflect.mock.calls[0][0]).toMatchObject({ incremental: true });
  });

  it('defaults to 30 days and rejects a bad configured value', async () => {
    expect(DEFAULT_DREAM_CONFIG.fullRescanDays).toBe(30);
    const { mkdtemp: mk } = await import('node:fs/promises');
    const home = await mk(join(tmpdir(), 'nexus-dream-cfg-'));
    roots.push(home);
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      vi.resetModules();
      for (const [configured, expected] of [[7, 7], [0, 0], [-3, 30], ['x', 30]] as const) {
        await mkdir(join(home, '.nexus'), { recursive: true });
        await writeFile(join(home, '.nexus', 'config.json'), JSON.stringify({ dream: { fullRescanDays: configured } }), 'utf-8');
        const mod = await import('./dream.js');
        const vaultMod = await import('./vault.js');
        vaultMod.invalidateCache();
        expect((await mod.resolveDreamConfig()).fullRescanDays).toBe(expected);
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      vi.resetModules();
    }
  });
});
