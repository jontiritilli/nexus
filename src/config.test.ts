import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const roots: string[] = [];

vi.mock('fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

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

describe('initVault', () => {
  it.each(['{', 'null', '[]', '{"vaultPath": 123}', '{"vaultPath":"  "}'])(
    'leaves an invalid config untouched when switching vaults (%s)',
    async (raw) => {
      const { home, vault } = await loadVaultWithHome({});
      const path = join(home, '.nexus', 'config.json');
      await writeFile(path, raw);
      await expect(vault.initVault(join(home, 'fresh'))).rejects.toThrow('config.json');
      expect(await readFile(path, 'utf8')).toBe(raw);
    },
  );

  it('keeps the prior vault when the requested directory cannot be created', async () => {
    const config = { vaultPath: '~/previous', dream: { threshold: 8 } };
    const { home, vault } = await loadVaultWithHome(config);
    const blocked = join(home, 'file');
    await writeFile(blocked, 'occupied');
    await expect(vault.initVault(join(blocked, 'vault'))).rejects.toThrow();
    expect(await vault.loadConfig()).toEqual(config);
  });

  it('rolls back both hook files if publishing the vault config fails', async () => {
    const { home, vault } = await loadVaultWithHome({ vaultPath: '~/previous' });
    const { prepareClaudeHooks } = await import('./setup.js');
    const settingsPath = join(home, 'settings.json');
    const hooksDir = join(home, 'hooks');
    const original = '{"theme":"dark"}';
    await writeFile(settingsPath, original);
    const { changes } = await prepareClaudeHooks({ settingsPath, hooksDir, nexusBin: '/bin/nexus' });
    const fs = await import('fs/promises');
    const originalFs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const fault = vi.mocked(fs.rename).mockImplementation(async (from, to) => {
      if (to === join(home, '.nexus', 'config.json')) throw new Error('simulated failure');
      return originalFs.rename(from, to);
    });
    try {
      await expect(vault.initVault('~/new', changes)).rejects.toThrow('simulated failure');
    } finally {
      fault.mockRestore();
    }
    expect(await readFile(settingsPath, 'utf8')).toBe(original);
    expect(await readdir(hooksDir)).toEqual([]);
    expect(await readdir(join(home, '.nexus'))).toEqual(['config.json']);
    expect(await vault.loadConfig()).toEqual({ vaultPath: '~/previous' });
  });

  it('preserves other settings and reuses the selected vault on subsequent runs', async () => {
    const { home, vault } = await loadVaultWithHome({ dream: { threshold: 8 } });
    const vaultPath = join(home, 'selected');
    expect(await vault.initVault('~/selected')).toEqual({ vaultPath, created: true });
    expect(await vault.initVault()).toEqual({ vaultPath, created: false });
    expect(await vault.loadConfig()).toEqual({ vaultPath: '~/selected', dream: { threshold: 8 } });
  });
});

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
