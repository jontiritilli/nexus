import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { fingerprintVault } from './audit-plan.js';
import { runAudit } from './audit-run.js';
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
  const root = await mkdtemp(join(tmpdir(), 'nexus-audit-run-'));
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

const applyOptions = { rebuildAffected: vi.fn(async () => {}) };
const analyze = { semantic: false, nowMs: Date.parse('2026-01-02T00:00:00.000Z') };

describe.sequential('audit run', () => {
  it('previews without changing the vault', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'preview-one', 'Durable fact for preview-one.');
    const before = await fingerprintVault(root);

    const report = await runAudit(root, { analyze, applyOptions });

    expect(report).toMatchObject({ applied: false, stopped: 'preview' });
    expect(report.passes[0].approved).toMatchObject({ 'missing-summary': 1 });
    expect(await fingerprintVault(root)).toEqual(before);
  });

  it('applies safe actions in passes until the vault converges', async () => {
    const root = await makeRoot();
    const paths = [
      await writeMemory(root, 'bulk-one', 'Durable fact for bulk-one.'),
      await writeMemory(root, 'bulk-two', 'Durable fact for bulk-two.'),
    ];

    const report = await runAudit(root, { apply: true, analyze, applyOptions });

    expect(report.stopped).toBe('converged');
    expect(report.passes[0]).toMatchObject({ approved: { 'missing-summary': 2 } });
    expect(report.passes[0].report_path).toBeDefined();
    expect(report.passes.at(-1)?.approved_total).toBe(0);
    for (const path of paths) {
      expect(matter(await readFile(path, 'utf-8')).data.summary).toMatch(/^Durable fact for bulk-/);
    }

    const rerun = await runAudit(root, { apply: true, analyze, applyOptions });
    expect(rerun.passes).toHaveLength(1);
    expect(rerun.stopped).toBe('converged');
  });

  it('only auto-approves the requested action types', async () => {
    const root = await makeRoot();
    const path = await writeMemory(root, 'filtered-one', 'Durable fact for filtered-one.');

    const report = await runAudit(root, { apply: true, types: ['tag-normalization'], analyze, applyOptions });

    expect(report.passes[0].approved_total).toBe(0);
    expect(report.pending).toMatchObject({ 'missing-summary': 1 });
    expect(matter(await readFile(path, 'utf-8')).data.summary).toBeUndefined();
  });

  it('rehearses on a copy and leaves the live vault untouched', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'rehearsed-one', 'Durable fact for rehearsed-one.');
    const before = await fingerprintVault(root);

    const report = await runAudit(root, { apply: true, rehearse: true, analyze, applyOptions });

    expect(report).toMatchObject({ rehearsal: true, stopped: 'converged' });
    expect(report.passes[0].approved_total).toBe(1);
    expect(await fingerprintVault(root)).toEqual(before);
    expect(process.env.NEXUS_VAULT_PATH).toBe(root);
  });

  it('never auto-approves a stale alias removal', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'alias-run', 'Durable fact for alias-run.');
    const aliasFile = join(root, '_config', 'project-aliases.json');
    await mkdir(join(root, '_config'), { recursive: true });
    await writeFile(aliasFile, JSON.stringify({ aliases: { 'gone-slug': 'new-id' } }), 'utf-8');
    await mkdir(join(root, 'dev'), { recursive: true });
    vi.stubEnv('NEXUS_DEV_ROOT', join(root, 'dev'));

    const report = await runAudit(root, { apply: true, analyze, applyOptions });
    vi.unstubAllEnvs();

    expect(report.pending).toMatchObject({ 'alias-stale': 1 });
    expect(report.passes.every((pass) => !('alias-stale' in pass.approved))).toBe(true);
    expect(JSON.parse(await readFile(aliasFile, 'utf-8'))).toEqual({ aliases: { 'gone-slug': 'new-id' } });
  });
});
