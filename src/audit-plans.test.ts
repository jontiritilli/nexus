import { afterEach, describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import matter from 'gray-matter';
import { analyzeVault } from './audit.js';
import { auditArtifactPaths } from './audit-apply.js';
import { auditPlansDir, choosePlanPath, cleanAuditPlans, formatPlanListing, listAuditPlans, parseAge } from './audit-plans.js';
import { writeAuditPlan } from './audit-plan.js';

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-audit-plans-'));
  roots.push(root);
  return root;
}

async function writeMemory(root: string, id: string): Promise<void> {
  const path = join(root, 'global', 'context', `${id}.md`);
  await mkdir(dirname(path), { recursive: true });
  const created = '2026-01-01T00:00:00.000Z';
  await writeFile(path, matter.stringify(`\nDurable fact for ${id}.`, {
    schema_version: 2, id, type: 'context', tier: 'global', project: '', canonical_project_id: '',
    tags: ['audit'], created, last_accessed: created, last_decayed: created, last_validated: created,
    access_count: 0, confidence: 1, weight: 0.5, status: 'active', supersedes: [], observed_at: created,
    evidence_refs: [], sensitivity: 'normal', injection_policy: 'automatic',
  }), 'utf-8');
}

async function savePlan(root: string, name: string, ageSeconds: number): Promise<{ path: string; hash: string }> {
  const analysis = await analyzeVault(root, { semantic: false, generatedAt: new Date().toISOString(), build: name });
  const path = join(auditPlansDir(root), `${name}.json`);
  await writeAuditPlan(path, analysis.plan);
  const when = new Date(Date.now() - ageSeconds * 1000);
  await utimes(path, when, when);
  return { path, hash: analysis.plan.plan_hash };
}

describe('listAuditPlans', () => {
  it('lists plans newest first with action counts and leaves out applied plans', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'one');
    const older = await savePlan(root, 'older', 300);
    const newer = await savePlan(root, 'newer', 10);
    const applied = await savePlan(root, 'applied', 100);
    const report = auditArtifactPaths(root, applied.hash).report;
    await mkdir(dirname(report), { recursive: true });
    await writeFile(report, '{}', 'utf-8');

    const listed = await listAuditPlans(root);
    expect(listed.map((plan) => plan.path)).toEqual([newer.path, older.path]);
    expect(listed[0]).toMatchObject({ source: 'analyze', valid: true, applied: false, stale: false });
    expect(listed[0].total).toBeGreaterThan(0);
    expect(listed[0].total).toBe(listed[0].pending + listed[0].approved + listed[0].rejected);

    const all = await listAuditPlans(root, { all: true });
    expect(all).toHaveLength(3);
    expect(all.find((plan) => plan.path === applied.path)?.applied).toBe(true);
  });

  it('marks a plan stale once the vault has changed', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'one');
    await savePlan(root, 'before-change', 10);
    await writeMemory(root, 'two');

    const [plan] = await listAuditPlans(root);
    expect(plan.stale).toBe(true);
    expect(formatPlanListing(plan, 0, root)).toContain('stale');
  });

  it('shows an unreadable or edited plan instead of hiding it', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'one');
    const good = await savePlan(root, 'good', 100);
    await writeFile(join(auditPlansDir(root), 'broken.json'), '{not json', 'utf-8');

    const listed = await listAuditPlans(root);
    expect(listed.find((plan) => plan.path.endsWith('broken.json'))).toMatchObject({ valid: false });
    expect(listed.find((plan) => plan.path === good.path)?.valid).toBe(true);
  });

  it('includes the review plans that audit run and dreaming leave behind', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'one');
    const analysis = await analyzeVault(root, { semantic: false, generatedAt: new Date().toISOString(), build: 'run' });
    const runPlan = join(root, '_migrations', 'runs', 'dream-2026-11-16T10-00-00-000Z', 'pass-1.json');
    await writeAuditPlan(runPlan, analysis.plan);

    const listed = await listAuditPlans(root);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ source: 'run', path: runPlan });
  });

  it('hides plans with no actions unless all is requested', async () => {
    const root = await makeRoot();
    const analysis = await analyzeVault(root, { semantic: false, generatedAt: new Date().toISOString(), build: 'empty' });
    expect(analysis.plan.actions).toHaveLength(0);
    await writeAuditPlan(join(auditPlansDir(root), 'empty.json'), analysis.plan);

    expect(await listAuditPlans(root)).toEqual([]);
    expect(await listAuditPlans(root, { all: true })).toHaveLength(1);
  });

  it('returns nothing when no plan has been made', async () => {
    expect(await listAuditPlans(await makeRoot())).toEqual([]);
  });
});

describe('choosePlanPath', () => {
  it('explains how to make a plan when there are none', async () => {
    await expect(choosePlanPath(await makeRoot(), { command: 'apply' })).rejects.toThrow(/nexus audit analyze/);
  });

  it('prints the list and refuses without a terminal, so scripts never wait for input', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'one');
    await savePlan(root, 'only', 10);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      await expect(choosePlanPath(root, { command: 'apply' })).rejects.toThrow(/Pass a plan path: nexus audit apply/);
    } finally {
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
    expect(log.mock.calls.flat().join('\n')).toContain('only.json');
  });
});

const DAY = 86_400_000;

async function age(path: string, days: number): Promise<void> {
  const when = new Date(Date.now() - days * DAY);
  await utimes(path, when, when);
}

async function present(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

describe('parseAge', () => {
  it('reads days, hours, and minutes', () => {
    expect(parseAge('7d')).toBe(7 * DAY);
    expect(parseAge('12h')).toBe(12 * 3_600_000);
    expect(parseAge('30m')).toBe(30 * 60_000);
  });

  it('rejects anything else', () => {
    for (const bad of ['', '7', 'd', '-1d', '1.5d', '7 days', '7w']) {
      expect(() => parseAge(bad)).toThrow(/Invalid age/);
    }
  });
});

describe('cleanAuditPlans', () => {
  async function seed(root: string) {
    const oldPlan = join(auditPlansDir(root), 'old.json');
    const newPlan = join(auditPlansDir(root), 'new.json');
    const oldRun = join(root, '_migrations', 'runs', 'dream-old');
    const newRun = join(root, '_migrations', 'runs', 'dream-new');
    const untouched = [
      join(root, '_migrations', 'reports', 'abc.json'),
      join(root, '_migrations', 'journals', 'abc.json'),
      join(root, '_migrations', 'snapshots', 'abc', 'manifest.json'),
    ];
    for (const path of [oldPlan, newPlan, join(oldRun, 'pass-1.json'), join(newRun, 'pass-1.json'), ...untouched]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, '{}', 'utf-8');
    }
    await age(oldPlan, 10);
    await age(join(oldRun, 'pass-1.json'), 10);
    await age(oldRun, 10);
    for (const path of untouched) await age(path, 100);
    return { oldPlan, newPlan, oldRun, newRun, untouched };
  }

  it('deletes old plans and old run folders, keeps recent ones, and never touches rollback artifacts', async () => {
    const root = await makeRoot();
    const files = await seed(root);

    const removed = await cleanAuditPlans(root, { olderThanMs: 7 * DAY });

    expect(removed.map((item) => [item.kind, item.path]).sort()).toEqual([
      ['plan', files.oldPlan],
      ['run', files.oldRun],
    ]);
    expect(await present(files.oldPlan)).toBe(false);
    expect(await present(files.oldRun)).toBe(false);
    expect(await present(files.newPlan)).toBe(true);
    expect(await present(files.newRun)).toBe(true);
    for (const path of files.untouched) expect(await present(path)).toBe(true);
  });

  it('removes nothing on a dry run but reports the same list', async () => {
    const root = await makeRoot();
    const files = await seed(root);

    const preview = await cleanAuditPlans(root, { olderThanMs: 7 * DAY, dryRun: true });

    expect(preview).toHaveLength(2);
    expect(await present(files.oldPlan)).toBe(true);
    expect(await present(files.oldRun)).toBe(true);
  });

  it('keeps a run folder while any file inside it is recent', async () => {
    const root = await makeRoot();
    const files = await seed(root);
    await writeFile(join(files.oldRun, 'pass-2.json'), '{}', 'utf-8');

    const removed = await cleanAuditPlans(root, { olderThanMs: 7 * DAY });

    expect(removed.map((item) => item.path)).not.toContain(files.oldRun);
    expect(await present(files.oldRun)).toBe(true);
  });

  it('refuses while a dream run holds its lock', async () => {
    const root = await makeRoot();
    await seed(root);
    await writeFile(join(root, '_migrations', 'dream.lock'), '{}', 'utf-8');

    await expect(cleanAuditPlans(root, { olderThanMs: 7 * DAY })).rejects.toThrow(/dream run is in progress/);
  });

  it('does nothing when there are no plans', async () => {
    expect(await cleanAuditPlans(await makeRoot(), { olderThanMs: DAY })).toEqual([]);
  });
});
