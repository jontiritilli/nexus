import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import matter from 'gray-matter';
import { analyzeVault } from './audit.js';
import { auditArtifactPaths } from './audit-apply.js';
import { auditPlansDir, choosePlanPath, formatPlanListing, listAuditPlans } from './audit-plans.js';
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
