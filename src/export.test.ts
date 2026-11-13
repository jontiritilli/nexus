import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importVault } from './export.js';

const roots: string[] = [];
let previous: string | undefined;

afterEach(async () => {
  if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
  else process.env.NEXUS_VAULT_PATH = previous;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('importVault guards', () => {
  it('rejects files carrying credentials or control tokens, including in dry runs', async () => {
    const source = await mkdtemp(join(tmpdir(), 'nexus-import-src-'));
    const vault = await mkdtemp(join(tmpdir(), 'nexus-import-vault-'));
    roots.push(source, vault);
    previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = vault;
    await mkdir(join(source, 'global', 'context'), { recursive: true });
    await writeFile(join(source, 'global', 'context', 'clean.md'), '---\nid: clean\n---\nA clean fact.\n');
    await writeFile(join(source, 'global', 'context', 'leaky.md'), `---\nid: leaky\n---\nUse ghp_${'x1Y2z3W4'.repeat(5)}\n`);

    const dryRun = await importVault(source, { dryRun: true });
    expect(dryRun).toMatchObject({ imported: 1 });
    expect(dryRun.errors).toEqual(['Rejected global/context/leaky.md: contains GitHub token']);

    const result = await importVault(source);
    expect(result.imported).toBe(1);
    expect(existsSync(join(vault, 'global', 'context', 'clean.md'))).toBe(true);
    expect(existsSync(join(vault, 'global', 'context', 'leaky.md'))).toBe(false);
  });
});
