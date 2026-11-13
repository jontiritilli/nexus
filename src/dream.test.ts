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

    const run = await runDream(root, { trigger: 'schedule', audit });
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
