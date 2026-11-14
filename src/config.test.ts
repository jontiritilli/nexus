import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// The config path is fixed when vault.js loads, so point HOME at a temp dir first.
async function loadVaultWithHome(config?: object) {
  const home = await mkdtemp(join(tmpdir(), 'nexus-config-'));
  roots.push(home);
  if (config) {
    await mkdir(join(home, '.nexus'), { recursive: true });
    await writeFile(join(home, '.nexus', 'config.json'), JSON.stringify(config), 'utf-8');
  }
  vi.stubEnv('HOME', home);
  vi.resetModules();
  return { home, vault: await import('./vault.js') };
}

describe('setVaultPath', () => {
  it('keeps the dream settings and any other keys when the vault path changes', async () => {
    const { home, vault } = await loadVaultWithHome({
      vaultPath: '/old/vault',
      dream: { threshold: 5, idleMinutes: 10 },
      extra: true,
    });
    await vault.setVaultPath('/new/vault');
    const saved = JSON.parse(await readFile(join(home, '.nexus', 'config.json'), 'utf-8'));
    expect(saved).toEqual({
      vaultPath: '/new/vault',
      dream: { threshold: 5, idleMinutes: 10 },
      extra: true,
    });
  });

  it('creates the config file when none exists', async () => {
    const { home, vault } = await loadVaultWithHome();
    await vault.setVaultPath('/fresh/vault');
    const saved = JSON.parse(await readFile(join(home, '.nexus', 'config.json'), 'utf-8'));
    expect(saved).toEqual({ vaultPath: '/fresh/vault' });
  });
});
