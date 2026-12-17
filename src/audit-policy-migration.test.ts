import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { analyzeVault } from './audit.js';
import {
  applyAuditPlan,
  auditArtifactPaths,
  reviewAuditPlan,
  rollbackAuditApply,
} from './audit-apply.js';
import {
  analyzePolicyMigration,
  formatPolicyMigrationPreview,
  rehearsePolicyMigration,
  summarizePolicyMigration,
} from './audit-policy-migration.js';
import { fingerprintVault, readAuditPlan, writeAuditPlan } from './audit-plan.js';
import { runAudit } from './audit-run.js';
import { readEvents } from './provenance.js';
import { invalidateCache, readAllMemories } from './vault.js';
import { rebuildIndex, searchSimilar, upsertMemoryEmbeddings } from './embeddings.js';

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
  const root = await mkdtemp(join(tmpdir(), 'nexus-policy-migration-'));
  roots.push(root);
  previousVaultPath = process.env.NEXUS_VAULT_PATH;
  process.env.NEXUS_VAULT_PATH = root;
  return root;
}

const created = '2026-01-01T00:00:00.000Z';
const BODY_SENTINEL = 'BODY-SENTINEL-4f9a';

async function writeRecord(
  root: string,
  id: string,
  frontmatter: Record<string, unknown> = {},
  body = `${BODY_SENTINEL} fact for ${id}.`,
): Promise<string> {
  const path = join(root, 'global', 'context', `${id}.md`);
  await mkdir(join(root, 'global', 'context'), { recursive: true });
  const data: Record<string, unknown> = {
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
    summary: `Summary of ${id}`,
    sensitivity: 'normal',
    injection_policy: 'automatic',
    ...frontmatter,
  };
  for (const key of Object.keys(data)) if (data[key] === undefined) delete data[key];
  await writeFile(path, matter.stringify(`\n${body}`, data), 'utf-8');
  return path;
}

async function rawPolicy(path: string): Promise<unknown> {
  return matter(await readFile(path, 'utf-8'), {}).data.injection_policy;
}

async function mixedVault(root: string): Promise<Record<string, string>> {
  return {
    healthcare: await writeRecord(root, 'healthcare', { sensitivity: 'confidential', injection_policy: 'never' }),
    vault: await writeRecord(root, 'vault-pin', { sensitivity: 'restricted', injection_policy: 'never' }),
    role: await writeRecord(root, 'role', { sensitivity: 'personal', injection_policy: 'on_request' }),
    plain: await writeRecord(root, 'plain', { injection_policy: 'automatic' }),
    legacyNormal: await writeRecord(root, 'normal-never', { sensitivity: 'normal', injection_policy: 'never' }),
  };
}

const noRebuild = { rebuildAffected: vi.fn(async () => {}) };

async function approvedPlan(root: string, name = 'plan.json'): Promise<string> {
  const plan = await analyzePolicyMigration(root, { generatedAt: '2026-09-09T00:00:00.000Z', build: 'test' });
  const path = join(root, '_plans', name);
  await writeAuditPlan(path, plan);
  await reviewAuditPlan(path, { approveTypes: ['policy-migration'] });
  return path;
}

describe.sequential('policy migration', () => {
  it('finds nothing in an old vault with missing or current policies', async () => {
    const root = await makeRoot();
    await writeRecord(root, 'no-policy', { injection_policy: undefined, sensitivity: undefined });
    await writeRecord(root, 'current', { injection_policy: 'on_request', sensitivity: 'personal' });
    const plan = await analyzePolicyMigration(root);
    expect(plan.actions).toHaveLength(0);
    expect(formatPolicyMigrationPreview(summarizePolicyMigration(plan))[0]).toMatch(/Nothing to migrate/);
  });

  it('proposes one review-required action per never record in a mixed vault', async () => {
    const root = await makeRoot();
    await mixedVault(root);
    const before = await fingerprintVault(root);
    const plan = await analyzePolicyMigration(root);
    expect(await fingerprintVault(root)).toEqual(before);
    expect(plan.actions.map((action) => action.memory_ids[0]).sort()).toEqual(['healthcare', 'normal-never', 'vault-pin']);
    for (const action of plan.actions) {
      expect(action).toMatchObject({
        action_type: 'policy-migration',
        review_required: true,
        decision: 'pending',
        mutation: { kind: 'update', patch: { injection_policy: 'on_request' } },
      });
      expect(action.before[action.memory_ids[0]]?.injection_policy).toBe('never');
      expect(action.after[action.memory_ids[0]]?.injection_policy).toBe('on_request');
      expect(action.evidence).toContain('backfill:N4');
    }
    const preview = summarizePolicyMigration(plan);
    expect(preview.total).toBe(3);
    expect(preview.by_sensitivity).toEqual({ confidential: 1, restricted: 1, normal: 1 });
    expect(preview.restricted).toEqual([expect.objectContaining({ id: 'vault-pin', summary: 'Summary of vault-pin' })]);
  });

  it('shows ids and summaries but never a body', async () => {
    const root = await makeRoot();
    await mixedVault(root);
    const plan = await analyzePolicyMigration(root);
    const text = [
      ...formatPolicyMigrationPreview(summarizePolicyMigration(plan)),
      JSON.stringify(plan),
    ].join('\n');
    expect(text).toContain('vault-pin');
    expect(text).toContain('Summary of vault-pin');
    expect(text).not.toContain(BODY_SENTINEL);
  });

  it('applies, records provenance backfill:N4, and a repeat run finds nothing', async () => {
    const root = await makeRoot();
    const paths = await mixedVault(root);
    const path = await approvedPlan(root);
    const report = await applyAuditPlan(path, root, noRebuild);
    expect(report).toMatchObject({ status: 'complete', no_op: false });
    expect(report.completed_action_ids).toHaveLength(3);
    for (const key of ['healthcare', 'vault', 'legacyNormal']) expect(await rawPolicy(paths[key])).toBe('on_request');
    expect(await rawPolicy(paths.role)).toBe('on_request');
    expect(await rawPolicy(paths.plain)).toBe('automatic');
    expect(noRebuild.rebuildAffected).toHaveBeenCalled();
    invalidateCache();
    const events = (await readEvents(root)).filter((event) => event.source === 'backfill:N4');
    expect(events.map((event) => event.memory_id).sort()).toEqual(['healthcare', 'normal-never', 'vault-pin']);
    expect((await analyzePolicyMigration(root)).actions).toHaveLength(0);
    expect((await analyzeVault(root, { semantic: false })).plan.actions.some((a) => a.action_type === 'policy-migration')).toBe(false);
  });

  it('rolls back to the stored never value from the snapshot', async () => {
    const root = await makeRoot();
    const paths = await mixedVault(root);
    const original = await fingerprintVault(root);
    const path = await approvedPlan(root);
    const plan = await readAuditPlan(path);
    const report = await applyAuditPlan(path, root, noRebuild);
    expect(await rawPolicy(paths.vault)).toBe('on_request');
    const rolledBack = await rollbackAuditApply(auditArtifactPaths(root, plan.plan_hash).report, root, {
      rebuild: vi.fn(async () => {}),
    });
    expect(rolledBack.status).toBe('rolled-back');
    expect(report.status).toBe('complete');
    expect(await rawPolicy(paths.vault)).toBe('never');
    expect(await rawPolicy(paths.healthcare)).toBe('never');
    expect(await fingerprintVault(root)).toEqual(original);
  });

  it('keeps migrated records retrievable on request through a real index rebuild', async () => {
    const root = await makeRoot();
    await mixedVault(root);
    const embedder = async (): Promise<number[]> => [1, 0];
    invalidateCache();
    await rebuildIndex(root, await readAllMemories(root), embedder);
    const request = async () => (await searchSimilar(root, [1, 0], { limit: 10, visibility: 'request' })).map((hit) => hit.id).sort();
    const automatic = async () => (await searchSimilar(root, [1, 0], { limit: 10, visibility: 'automatic' })).map((hit) => hit.id).sort();
    const expectedRequest = ['healthcare', 'normal-never', 'plain', 'role', 'vault-pin'];
    expect(await request()).toEqual(expectedRequest);
    expect(await automatic()).toEqual(['plain']);

    const realRebuild = async (vaultPath: string, ids: string[]): Promise<void> => {
      invalidateCache();
      const byId = new Map((await readAllMemories(vaultPath)).map((memory) => [memory.id, memory]));
      for (const id of ids) await upsertMemoryEmbeddings(vaultPath, byId.get(id)!, embedder);
    };
    const path = await approvedPlan(root);
    await applyAuditPlan(path, root, { rebuildAffected: realRebuild });
    expect(await request()).toEqual(expectedRequest);
    expect(await automatic()).toEqual(['plain']);
    const lancedb = await import('@lancedb/lancedb');
    const table = await (await lancedb.connect(join(root, '_lancedb'))).openTable('memories');
    const rows = await table.query().toArray();
    expect(rows.every((row: any) => row.injectionPolicy === 'on_request' || row.injectionPolicy === 'automatic')).toBe(true);
  });

  it('resumes after a partial failure and finishes every record once', async () => {
    const root = await makeRoot();
    const paths = await mixedVault(root);
    const path = await approvedPlan(root);
    await expect(applyAuditPlan(path, root, { ...noRebuild, failAfterActions: 1 }))
      .rejects.toThrow(/Induced audit apply failure/);
    const converted = await Promise.all(['healthcare', 'vault', 'legacyNormal'].map((key) => rawPolicy(paths[key])));
    expect(converted.filter((value) => value === 'on_request')).toHaveLength(1);
    const resumed = await applyAuditPlan(path, root, noRebuild);
    expect(resumed).toMatchObject({ status: 'complete', no_op: false });
    expect(resumed.completed_action_ids).toHaveLength(3);
    for (const key of ['healthcare', 'vault', 'legacyNormal']) expect(await rawPolicy(paths[key])).toBe('on_request');
  });

  it('rehearses on a copy and leaves the live vault untouched', async () => {
    const root = await makeRoot();
    const paths = await mixedVault(root);
    const before = await fingerprintVault(root);
    const result = await rehearsePolicyMigration(root, {
      applyOptions: noRebuild,
      rollbackRebuild: vi.fn(async () => {}),
    });
    expect(result).toMatchObject({ applied: 3, remaining_after_apply: 0, rollback_restored: true });
    expect(result.preview.total).toBe(3);
    expect(await fingerprintVault(root)).toEqual(before);
    expect(await rawPolicy(paths.vault)).toBe('never');
    expect(process.env.NEXUS_VAULT_PATH).toBe(root);
  });

  it('is never auto-approved by approve-safe or audit run', async () => {
    const root = await makeRoot();
    const paths = await mixedVault(root);
    const plan = await analyzePolicyMigration(root);
    const path = join(root, '_plans', 'safe.json');
    await writeAuditPlan(path, plan);
    const reviewed = await reviewAuditPlan(path, { approveSafe: true }).catch((error: Error) => error);
    // Nothing is safe to approve, so either no decision changes or the call refuses.
    if (!(reviewed instanceof Error)) expect(reviewed.actions.every((a) => a.decision === 'pending')).toBe(true);

    const report = await runAudit(root, {
      apply: true,
      analyze: { semantic: false },
      applyOptions: noRebuild,
      types: ['policy-migration'],
    });
    expect(report.pending['policy-migration']).toBe(3);
    expect(await rawPolicy(paths.vault)).toBe('never');
    expect(await rawPolicy(paths.healthcare)).toBe('never');
  });

  it('limits approve-type to policy-migration', async () => {
    const root = await makeRoot();
    await mixedVault(root);
    const plan = await analyzePolicyMigration(root);
    const path = join(root, '_plans', 'type-limit.json');
    await writeAuditPlan(path, plan);
    await expect(reviewAuditPlan(path, { approveTypes: ['schema-upgrade'] })).rejects.toThrow(/supports only policy-migration/);
  });

  it('rejects a tampered policy-migration action', async () => {
    const root = await makeRoot();
    await mixedVault(root);
    const plan = await analyzePolicyMigration(root);
    const action = plan.actions[0];
    const { action_id: _id, decision: _decision, ...rest } = action;
    expect(rest.mutation).toMatchObject({ kind: 'update' });
    const bad = { ...plan, actions: [{ ...action, review_required: false }] };
    await expect(writeAuditPlan(join(root, 'bad.json'), bad as typeof plan)).rejects.toThrow();
  });
});
