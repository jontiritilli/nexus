import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { analyzeVault } from './audit.js';
import { fingerprintVault, readAuditPlan, writeAuditPlan } from './audit-plan.js';
import {
  applyAuditPlan,
  auditArtifactPaths,
  getAuditMaintenanceStatus,
  reviewAuditPlan,
  rollbackAuditApply,
} from './audit-apply.js';
import { invalidateCache, updateMemory } from './vault.js';
import { setProjectAliases } from './project.js';

const roots: string[] = [];
let previousVaultPath: string | undefined;

afterEach(async () => {
  invalidateCache();
  setProjectAliases(new Map());
  if (previousVaultPath === undefined) delete process.env.NEXUS_VAULT_PATH;
  else process.env.NEXUS_VAULT_PATH = previousVaultPath;
  previousVaultPath = undefined;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-audit-apply-'));
  roots.push(root);
  previousVaultPath = process.env.NEXUS_VAULT_PATH;
  process.env.NEXUS_VAULT_PATH = root;
  return root;
}

async function writeMemory(root: string, id: string, content: string): Promise<string> {
  const path = join(root, 'global', 'context', `${id}.md`);
  await mkdir(join(root, 'global', 'context'), { recursive: true });
  const created = '2026-01-01T00:00:00.000Z';
  await writeFile(path, matter.stringify(`\n${content}`, {
    schema_version: 2,
    id,
    type: 'context',
    tier: 'global',
    project: '',
    canonical_project_id: '',
    tags: ['audit'],
    created,
    last_accessed: created,
    last_decayed: created,
    last_validated: created,
    access_count: 0,
    confidence: 1,
    weight: 0.5,
    status: 'active',
    supersedes: [],
    observed_at: created,
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
  }), 'utf-8');
  return path;
}

async function missingSummaryPlan(root: string, ids: string[]): Promise<{
  path: string;
  planHash: string;
}> {
  for (const id of ids) await writeMemory(root, id, `Durable fact for ${id}.`);
  const analysis = await analyzeVault(root, {
    semantic: false,
    generatedAt: '2026-09-09T00:00:00.000Z',
    build: 'test-build',
  });
  const summaryActions = analysis.plan.actions.filter((action) => action.action_type === 'missing-summary');
  expect(summaryActions).toHaveLength(ids.length);
  const path = join(root, 'plans', 'audit.json');
  await writeAuditPlan(path, analysis.plan);
  const reviewed = await reviewAuditPlan(path, { approveSafe: true });
  return { path, planHash: reviewed.plan_hash };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe.sequential('audit plan apply', () => {
  it('dry-runs without writes, applies with artifacts, and safely no-ops on reapply', async () => {
    const root = await makeRoot();
    const { path, planHash } = await missingSummaryPlan(root, ['dry-run-one']);
    const before = await fingerprintVault(root);
    const rebuildAffected = vi.fn(async () => {});

    const dryRun = await applyAuditPlan(path, root, { dryRun: true, rebuildAffected });
    expect(dryRun.status).toBe('dry-run');
    expect(await fingerprintVault(root)).toEqual(before);
    expect(await pathExists(join(root, '_migrations'))).toBe(false);

    const applied = await applyAuditPlan(path, root, { rebuildAffected });
    expect(applied).toMatchObject({ status: 'complete', no_op: false });
    expect(applied.retrieval_verification).toMatchObject({
      episodes_scanned: 0,
      episodes_evaluated: 0,
      episode_hit_rate: null,
    });
    expect(rebuildAffected).toHaveBeenCalledWith(root, ['dry-run-one']);
    const document = matter(await readFile(join(root, 'global', 'context', 'dry-run-one.md'), 'utf-8'));
    expect(document.data.summary).toBe('Durable fact for dry-run-one.');
    const artifacts = auditArtifactPaths(root, planHash);
    expect(await pathExists(join(artifacts.snapshot, 'manifest.json'))).toBe(true);
    expect(await pathExists(artifacts.journal)).toBe(true);
    expect(await pathExists(artifacts.report)).toBe(true);
    await expect(getAuditMaintenanceStatus(root)).resolves.toMatchObject({
      reportCount: 1,
      lastRun: {
        plan_hash: planHash,
        status: 'complete',
      },
    });
    expect((await getAuditMaintenanceStatus(root)).lastRun?.completed_action_ids).toHaveLength(1);

    const reapplied = await applyAuditPlan(path, root, { rebuildAffected });
    expect(reapplied).toMatchObject({ status: 'complete', no_op: true });
    expect(rebuildAffected).toHaveBeenCalledTimes(1);
  });

  it('applies a reviewed plan after hooks touch access and decay metadata', async () => {
    const root = await makeRoot();
    const { path } = await missingSummaryPlan(root, ['touched-one']);
    const rebuildAffected = vi.fn(async () => {});
    const touchedPath = join(root, 'global', 'context', 'touched-one.md');
    const touched = matter(await readFile(touchedPath, 'utf-8'));
    await writeFile(touchedPath, matter.stringify(touched.content, {
      ...touched.data,
      last_accessed: '2026-09-10T00:00:00.000Z',
      access_count: 7,
      last_decayed: '2026-09-10T00:00:00.000Z',
      weight: 0.42,
    }), 'utf-8');
    invalidateCache();

    const applied = await applyAuditPlan(path, root, { rebuildAffected });
    expect(applied).toMatchObject({ status: 'complete', no_op: false });
    const document = matter(await readFile(touchedPath, 'utf-8'));
    expect(document.data.summary).toBe('Durable fact for touched-one.');
    expect(document.data.access_count).toBe(7);
  });

  it('still rejects a reviewed plan when durable memory fields change', async () => {
    const root = await makeRoot();
    const { path } = await missingSummaryPlan(root, ['retagged-one']);
    const memoryPath = join(root, 'global', 'context', 'retagged-one.md');
    const document = matter(await readFile(memoryPath, 'utf-8'));
    await writeFile(memoryPath, matter.stringify(document.content, {
      ...document.data,
      tags: ['audit', 'changed'],
    }), 'utf-8');
    invalidateCache();

    await expect(applyAuditPlan(path, root, { rebuildAffected: vi.fn(async () => {}) }))
      .rejects.toThrow('Vault changed after audit');
  });

  it('resumes from the durable checkpoint after an induced mid-apply failure', async () => {
    const root = await makeRoot();
    const ids = ['resume-one', 'resume-two'];
    const { path, planHash } = await missingSummaryPlan(root, ids);
    const rebuildAffected = vi.fn(async () => {});

    await expect(applyAuditPlan(path, root, {
      failAfterActions: 1,
      rebuildAffected,
    })).rejects.toThrow(/Induced audit apply failure/);
    const artifacts = auditArtifactPaths(root, planHash);
    const failedReport = JSON.parse(await readFile(artifacts.report, 'utf-8'));
    expect(failedReport).toMatchObject({ status: 'failed' });
    expect(failedReport.completed_action_ids).toHaveLength(1);

    const resumed = await applyAuditPlan(path, root, { rebuildAffected });
    expect(resumed).toMatchObject({ status: 'complete', no_op: false });
    expect(resumed.completed_action_ids).toHaveLength(2);
    for (const id of ids) {
      const document = matter(await readFile(join(root, 'global', 'context', `${id}.md`), 'utf-8'));
      expect(document.data.summary).toBe(`Durable fact for ${id}.`);
    }
  });

  it('rolls an interrupted apply back to byte-identical memories and provenance', async () => {
    const root = await makeRoot();
    const { path, planHash } = await missingSummaryPlan(root, ['rollback-one', 'rollback-two']);
    const before = await fingerprintVault(root);
    const rebuildAffected = vi.fn(async () => {});

    await expect(applyAuditPlan(path, root, {
      failAfterActions: 1,
      rebuildAffected,
    })).rejects.toThrow(/roll back/);
    const artifacts = auditArtifactPaths(root, planHash);
    const appliedBeforeCorruption = await fingerprintVault(root);
    const snapshotMemory = join(artifacts.snapshot, 'files', 'global', 'context', 'rollback-one.md');
    const originalSnapshotMemory = await readFile(snapshotMemory);
    await writeFile(snapshotMemory, Buffer.concat([originalSnapshotMemory, Buffer.from('\ncorrupt')]));
    await expect(rollbackAuditApply(artifacts.report, root, { rebuild: vi.fn(async () => {}) }))
      .rejects.toThrow(/checksum/i);
    expect(await fingerprintVault(root)).toEqual(appliedBeforeCorruption);
    await writeFile(snapshotMemory, originalSnapshotMemory);
    const originalReport = await readFile(artifacts.report, 'utf-8');
    const tamperedReport = JSON.parse(originalReport);
    tamperedReport.completed_action_ids = [];
    await writeFile(artifacts.report, `${JSON.stringify(tamperedReport, null, 2)}\n`, 'utf-8');
    await expect(rollbackAuditApply(artifacts.report, root, { rebuild: vi.fn(async () => {}) }))
      .rejects.toThrow(/report hash mismatch/i);
    expect(await fingerprintVault(root)).toEqual(appliedBeforeCorruption);
    await writeFile(artifacts.report, originalReport, 'utf-8');
    const rebuild = vi.fn(async () => {});
    const rolledBack = await rollbackAuditApply(artifacts.report, root, { rebuild });

    expect(rolledBack).toMatchObject({ status: 'rolled-back', no_op: false });
    expect(await fingerprintVault(root)).toEqual(before);
    expect(rebuild).toHaveBeenCalledOnce();
    const second = await rollbackAuditApply(artifacts.report, root, { rebuild });
    expect(second.no_op).toBe(true);
    expect(rebuild).toHaveBeenCalledOnce();
  });

  it('records explicit per-action approvals and rejections before apply', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'review-one', 'First review fact.');
    await writeMemory(root, 'review-two', 'Second review fact.');
    const analysis = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
    });
    const path = join(root, 'plans', 'audit.json');
    await writeAuditPlan(path, analysis.plan);
    const first = analysis.plan.actions.find((action) => action.memory_ids.includes('review-one'))!;
    const second = analysis.plan.actions.find((action) => action.memory_ids.includes('review-two'))!;

    const reviewed = await reviewAuditPlan(path, {
      approve: [first.action_id],
      reject: [second.action_id],
    });
    expect(reviewed.plan_hash).not.toBe(analysis.plan.plan_hash);
    expect(reviewed.actions.find((action) => action.action_id === first.action_id)?.decision).toBe('approved');
    expect(reviewed.actions.find((action) => action.action_id === second.action_id)?.decision).toBe('rejected');
    const dryRun = await applyAuditPlan(path, root, { dryRun: true });
    expect(dryRun.selected_action_ids).toEqual([first.action_id]);
  });

  it('materializes a legacy path-derived memory as complete schema v2 metadata', async () => {
    const root = await makeRoot();
    const dir = join(root, 'projects', 'nexus', 'context');
    await mkdir(dir, { recursive: true });
    const memoryPath = join(dir, 'legacy-schema.md');
    await writeFile(memoryPath, '---\nid: legacy-schema\ntags: architecture, migration\nweight: 0.5\nconfidence: 1\naccess_count: 2\ncreated: 2026-01-01\nlast_accessed: 2026-01-02\nlast_decayed: 2026-01-03\n---\nLegacy project context.', 'utf-8');
    const analysis = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
    });
    expect(analysis.plan.actions).toEqual([
      expect.objectContaining({ action_type: 'schema-upgrade', review_required: true }),
    ]);
    const planPath = join(root, 'plans', 'legacy.json');
    await writeAuditPlan(planPath, analysis.plan);
    await reviewAuditPlan(planPath, { approve: [analysis.plan.actions[0].action_id] });
    const rebuildAffected = vi.fn(async () => {});
    await applyAuditPlan(planPath, root, { rebuildAffected });

    const data = matter(await readFile(memoryPath, 'utf-8')).data;
    expect(data).toMatchObject({
      id: 'legacy-schema',
      schema_version: 2,
      type: 'context',
      tier: 'project',
      project: 'nexus',
      canonical_project_id: 'nexus',
      tags: ['architecture', 'migration'],
      summary: 'Legacy project context.',
      status: 'active',
      sensitivity: 'normal',
      injection_policy: 'automatic',
    });
    expect(rebuildAffected).toHaveBeenCalledWith(root, ['legacy-schema']);
  });

  it('applies schema prerequisites before superseding a legacy duplicate', async () => {
    const root = await makeRoot();
    const firstPath = await writeMemory(root, 'legacy-duplicate-a', 'The durable store is PostgreSQL.');
    const secondPath = await writeMemory(root, 'legacy-duplicate-b', 'The durable store is PostgreSQL.');
    for (const path of [firstPath, secondPath]) {
      const document = matter(await readFile(path, 'utf-8'));
      document.data.schema_version = 1;
      await writeFile(path, matter.stringify(document.content, document.data), 'utf-8');
    }
    const analysis = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
    });
    const duplicate = analysis.plan.actions.find((action) => action.action_type === 'exact-duplicate')!;
    expect(duplicate.depends_on).toHaveLength(2);
    const planPath = join(root, 'plans', 'legacy-duplicates.json');
    await writeAuditPlan(planPath, analysis.plan);
    await reviewAuditPlan(planPath, {
      approve: [...duplicate.depends_on, duplicate.action_id],
    });

    await applyAuditPlan(planPath, root, { rebuildAffected: vi.fn(async () => {}) });

    expect(duplicate.mutation.kind).toBe('supersede');
    if (duplicate.mutation.kind !== 'supersede') return;
    const predecessor = matter(await readFile(
      join(root, 'global', 'context', `${duplicate.mutation.predecessor_id}.md`),
      'utf-8',
    )).data;
    const successor = matter(await readFile(
      join(root, 'global', 'context', `${duplicate.mutation.successor_id}.md`),
      'utf-8',
    )).data;
    expect(predecessor).toMatchObject({ schema_version: 2, status: 'superseded' });
    expect(successor.supersedes).toContain(duplicate.mutation.predecessor_id);
  });

  it('blocks ordinary writes held by a live migration and recovers a dead lock', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'locked-memory', 'Lock test.');
    const lockPath = join(root, '_migrations', 'apply.lock');
    await mkdir(join(root, '_migrations'), { recursive: true });
    await writeFile(lockPath, '1\n2026-09-09T00:00:00.000Z\n', 'utf-8');
    await expect(updateMemory('locked-memory', { summary: 'blocked' })).rejects.toThrow(/writes are paused/i);
    await writeFile(lockPath, '2147483647\n2026-09-09T00:00:00.000Z\n', 'utf-8');
    await expect(updateMemory('locked-memory', { summary: 'recovered' })).resolves.toMatchObject({ summary: 'recovered' });
    expect(await pathExists(lockPath)).toBe(false);
  });

  it('rejects stale plans, unapproved actions, and tampered artifacts before mutation', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'stale-plan-one', 'Original fact.');
    const analysis = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
    });
    const path = join(root, 'plans', 'audit.json');
    await writeAuditPlan(path, analysis.plan);

    await expect(applyAuditPlan(path, root, { dryRun: true })).rejects.toThrow(/no approved actions/i);
    await reviewAuditPlan(path, { approveSafe: true });
    const memoryPath = join(root, 'global', 'context', 'stale-plan-one.md');
    await writeFile(memoryPath, `${await readFile(memoryPath, 'utf-8')}\nexternal change\n`, 'utf-8');
    await expect(applyAuditPlan(path, root, { dryRun: true })).rejects.toThrow(/changed after audit/i);

    const plan = await readAuditPlan(path);
    const tampered = { ...plan, actions: plan.actions.map((action, index) => index === 0
      ? { ...action, explanation: 'tampered' }
      : action) };
    await writeFile(path, `${JSON.stringify(tampered, null, 2)}\n`, 'utf-8');
    await expect(applyAuditPlan(path, root, { dryRun: true })).rejects.toThrow(/hash mismatch/i);
  });
  it('migrates a project slug to its git-remote ID, keeps the old slug as an alias, and rolls back', async () => {
    const root = await makeRoot();
    const devRoot = join(root, 'dev');
    const repo = join(devRoot, 'scratch-dir');
    await mkdir(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:acme/Real-Name.git']);

    const projectDir = join(root, 'projects', 'scratch-dir', 'context');
    await mkdir(projectDir, { recursive: true });
    const created = '2026-01-01T00:00:00.000Z';
    const file = join(projectDir, 'proj-fact.md');
    await writeFile(file, matter.stringify('\nProject fact.', {
      schema_version: 2, id: 'proj-fact', type: 'context', tier: 'project',
      project: 'scratch-dir', canonical_project_id: 'scratch-dir', tags: ['audit'],
      summary: 'Project fact.', created, last_accessed: created, last_decayed: created,
      last_validated: created, access_count: 0, confidence: 1, weight: 0.5, status: 'active',
      supersedes: [], observed_at: created, evidence_refs: [], sensitivity: 'normal',
      injection_policy: 'automatic',
    }), 'utf-8');

    const analysis = await analyzeVault(root, { semantic: false, devRoot, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' });
    const migrations = analysis.plan.actions.filter((action) => action.action_type === 'project-id-migration');
    expect(migrations).toHaveLength(1);
    expect(migrations[0].review_required).toBe(true);

    const path = join(root, 'plans', 'audit.json');
    await writeAuditPlan(path, analysis.plan);
    const reviewed = await reviewAuditPlan(path, { approve: [migrations[0].action_id] });
    const rebuildAffected = vi.fn(async () => {});
    const applied = await applyAuditPlan(path, root, { rebuildAffected });
    expect(applied.status).toBe('complete');

    const moved = join(root, 'projects', 'real-name', 'context', 'proj-fact.md');
    const data = matter(await readFile(moved, 'utf-8')).data;
    expect(data).toMatchObject({ project: 'real-name', canonical_project_id: 'real-name' });
    expect(await pathExists(file)).toBe(false);
    expect(JSON.parse(await readFile(join(root, '_config', 'project-aliases.json'), 'utf-8')))
      .toEqual({ aliases: { 'scratch-dir': 'real-name' } });

    const again = await analyzeVault(root, { semantic: false, devRoot, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' });
    expect(again.plan.actions.filter((action) => action.action_type === 'project-id-migration')).toHaveLength(0);

    await rollbackAuditApply(auditArtifactPaths(root, reviewed.plan_hash).report, root, { rebuild: vi.fn(async () => {}) });
    expect(await pathExists(file)).toBe(true);
    expect(await pathExists(moved)).toBe(false);
    expect(await pathExists(join(root, '_config', 'project-aliases.json'))).toBe(false);
  });

  it('removes a stale project alias after review, deletes the emptied file, and rolls back', async () => {
    const root = await makeRoot();
    const devRoot = join(root, 'dev');
    await mkdir(devRoot, { recursive: true });
    await writeMemory(root, 'unrelated', 'Unrelated fact.');
    const aliasFile = join(root, '_config', 'project-aliases.json');
    await mkdir(join(root, '_config'), { recursive: true });
    const original = `${JSON.stringify({ aliases: { 'bad-slug': '' } }, null, 2)}\n`;
    await writeFile(aliasFile, original, 'utf-8');
    const options = { semantic: false, devRoot, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' };

    const analysis = await analyzeVault(root, options);
    const stale = analysis.plan.actions.filter((action) => action.action_type === 'alias-stale');
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ review_required: true, memory_ids: [], mutation: { kind: 'alias-remove', alias: 'bad-slug', target: '' } });

    const path = join(root, 'plans', 'audit.json');
    await writeAuditPlan(path, analysis.plan);
    const reviewed = await reviewAuditPlan(path, { approve: [stale[0].action_id] });
    const applied = await applyAuditPlan(path, root, { rebuildAffected: vi.fn(async () => {}) });
    expect(applied.status).toBe('complete');
    expect(await pathExists(aliasFile)).toBe(false);

    const again = await analyzeVault(root, options);
    expect(again.plan.actions.filter((action) => action.action_type === 'alias-stale')).toHaveLength(0);

    await rollbackAuditApply(auditArtifactPaths(root, reviewed.plan_hash).report, root, { rebuild: vi.fn(async () => {}) });
    expect(await readFile(aliasFile, 'utf-8')).toBe(original);
  });

  it('keeps the other aliases when one stale alias is removed', async () => {
    const root = await makeRoot();
    const devRoot = join(root, 'dev');
    await mkdir(join(devRoot, 'alive-slug'), { recursive: true });
    await writeMemory(root, 'unrelated', 'Unrelated fact.');
    await mkdir(join(root, '_config'), { recursive: true });
    const aliasFile = join(root, '_config', 'project-aliases.json');
    await writeFile(aliasFile, JSON.stringify({ aliases: { 'gone-slug': '', 'alive-slug': 'b', 'self-slug': 'self-slug' } }), 'utf-8');
    const options = { semantic: false, devRoot, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' };

    const analysis = await analyzeVault(root, options);
    const stale = analysis.plan.actions.filter((action) => action.action_type === 'alias-stale');
    expect(stale.map((action) => (action.mutation as { alias: string }).alias).sort()).toEqual(['gone-slug', 'self-slug']);
    const path = join(root, 'plans', 'audit.json');
    await writeAuditPlan(path, analysis.plan);
    await reviewAuditPlan(path, { approve: stale.map((action) => action.action_id) });
    await applyAuditPlan(path, root, { rebuildAffected: vi.fn(async () => {}) });
    expect(JSON.parse(await readFile(aliasFile, 'utf-8'))).toEqual({ aliases: { 'alive-slug': 'b' } });
  });

  it('refuses a stale alias removal when the alias changed after the audit', async () => {
    const root = await makeRoot();
    const devRoot = join(root, 'dev');
    await mkdir(devRoot, { recursive: true });
    await writeMemory(root, 'unrelated', 'Unrelated fact.');
    const aliasFile = join(root, '_config', 'project-aliases.json');
    await mkdir(join(root, '_config'), { recursive: true });
    await writeFile(aliasFile, JSON.stringify({ aliases: { 'bad-slug': '' } }), 'utf-8');
    const analysis = await analyzeVault(root, { semantic: false, devRoot, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' });
    const stale = analysis.plan.actions.filter((action) => action.action_type === 'alias-stale');
    const path = join(root, 'plans', 'audit.json');
    await writeAuditPlan(path, analysis.plan);
    await reviewAuditPlan(path, { approve: [stale[0].action_id] });

    const changed = JSON.stringify({ aliases: { 'bad-slug': 'other-id' } });
    await writeFile(aliasFile, changed, 'utf-8');
    await expect(applyAuditPlan(path, root, { rebuildAffected: vi.fn(async () => {}) })).rejects.toThrow(/changed after audit/);
    expect(await readFile(aliasFile, 'utf-8')).toBe(changed);
  });
  it('refuses to approve an action that needs a manual change, and says what to do', async () => {
    const root = await makeRoot();
    const section = (name: string) => `## ${name}\n\n${'Durable detail. '.repeat(190)}\n\n`;
    await writeMemory(root, 'compound', `${section('One')}${section('Two')}`);
    const analysis = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' });
    const manual = analysis.plan.actions.find((action) => action.mutation.kind === 'manual');
    expect(manual).toBeTruthy();
    const path = join(root, 'plans', 'audit.json');
    await writeAuditPlan(path, analysis.plan);

    await expect(reviewAuditPlan(path, { approve: [manual!.action_id] })).rejects.toThrow(/by hand, so it cannot be approved/);
    expect((await readAuditPlan(path)).actions.find((action) => action.action_id === manual!.action_id)?.decision).toBe('pending');
  });

  it('supersedes the older memory when a prose supersession is approved and applied', async () => {
    const root = await makeRoot();
    const write = async (id: string, content: string, created: string) => {
      const path = join(root, 'global', 'context', `${id}.md`);
      await mkdir(join(root, 'global', 'context'), { recursive: true });
      await writeFile(path, matter.stringify(`\n${content}`, {
        schema_version: 2, id, type: 'context', tier: 'global', project: '', canonical_project_id: '',
        tags: ['deploy', 'tooling'], created, last_accessed: created, last_decayed: created, last_validated: created,
        access_count: 0, confidence: 1, weight: 0.5, status: 'active', supersedes: [], observed_at: created,
        evidence_refs: [], sensitivity: 'normal', injection_policy: 'automatic', summary: content,
      }), 'utf-8');
      return path;
    };
    const older = await write('deployment-pipeline-jenkins', 'The deployment pipeline runs on Jenkins.', '2019-01-01T00:00:00.000Z');
    await write('deployment-pipeline-actions', 'The deployment pipeline no longer uses Jenkins. It now runs on GitHub Actions.', '2026-01-01T00:00:00.000Z');
    const analysis = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' });
    const action = analysis.plan.actions.find((item) => item.action_type === 'prose-supersession');
    expect(action?.mutation.kind).toBe('supersede');
    const path = join(root, 'plans', 'audit.json');
    await writeAuditPlan(path, analysis.plan);
    await reviewAuditPlan(path, { approve: [action!.action_id] });

    const applied = await applyAuditPlan(path, root, { rebuildAffected: vi.fn(async () => {}) });

    expect(applied.status).toBe('complete');
    expect(matter(await readFile(older, 'utf-8')).data.status).toBe('superseded');
  });
});
