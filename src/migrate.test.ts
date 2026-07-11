import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import matter from 'gray-matter';
import { repairMemories } from './migrate.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe('repairMemories', () => {
  it('repairs corrupted memories and preserves healthy files byte-for-byte', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-migrate-'));
    roots.push(root);
    const dir = join(root, 'global', 'context');
    await mkdir(dir, { recursive: true });
    const corrupt = join(dir, 'corrupt.md');
    const healthy = join(dir, 'healthy.md');
    await writeFile(corrupt, '---\ntype: context\nweight: .nan\n---\ncorrupt');
    const healthyRaw = '---\nid: healthy\ntype: context\nweight: 0.7\nconfidence: 0.8\ncreated: 2025-01-01T00:00:00.000Z\nlast_decayed: 2025-01-01T00:00:00.000Z\nlast_accessed: 2025-01-01T00:00:00.000Z\n---\nhealthy';
    await writeFile(healthy, healthyRaw);

    const summary = await repairMemories(root);
    const repaired = matter(await readFile(corrupt, 'utf-8')).data;
    expect(summary.weight).toBe(1);
    expect(repaired.weight).toBe(0.5);
    expect(repaired.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isFinite(new Date(repaired.created).getTime())).toBe(true);
    expect(await readFile(healthy, 'utf-8')).toBe(healthyRaw);
  });

  it('does not write in dry-run mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-migrate-'));
    roots.push(root);
    const dir = join(root, 'global', 'context');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'corrupt.md');
    const raw = '---\ntype: context\nweight: .nan\n---\ndry-run corruption';
    await writeFile(file, raw);
    const summary = await repairMemories(root, true);
    expect(summary.weight).toBe(1);
    expect(await readFile(file, 'utf-8')).toBe(raw);
  });
});

describe('migrate', () => {
  it('reports flat-root repairs honestly and rebuilds after id backfill', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-migrate-'));
    roots.push(root);
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    const dir = join(root, 'context');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'legacy.md'), '---\ntype: context\nweight: .nan\n---\nlegacy');
    try {
      const { migrate } = await import('./migrate.js');
      const dry = await migrate({ dryRun: true });
      const rebuild = vi.fn(async () => {});
      const real = await migrate({ rebuild });
      expect(dry.repaired.weight).toBe(real.repaired.weight);
      expect(dry.repaired.id).toBe(real.repaired.id);
      expect(rebuild).toHaveBeenCalledOnce();
      expect(real.reindexed).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
    }
  });
});
