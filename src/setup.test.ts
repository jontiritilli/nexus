import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { injectClaudeHooks, removeStaleContextHooks } from './setup.js';

let tempDir: string;
let settingsPath: string;
let hooksDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'nexus-setup-test-'));
  settingsPath = join(tempDir, 'settings.json');
  hooksDir = join(tempDir, 'hooks');
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

// T1.5: injectClaudeHooks migrates old context --hook entry to exactly one with --semantic
describe('injectClaudeHooks - stale entry migration (T1.5)', () => {
  it('replaces a stale context --hook entry with context --hook --semantic', async () => {
    // Simulate a settings.json that has the OLD hook (without --semantic)
    const oldCommand = '/usr/local/bin/nexus context --hook';
    const initial = {
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: oldCommand }] },
        ],
      },
    };
    await writeFile(settingsPath, JSON.stringify(initial, null, 2), 'utf-8');

    await injectClaudeHooks({
      settingsPath,
      hooksDir,
      nexusBin: '/usr/local/bin/nexus',
    });

    const raw = await readFile(settingsPath, 'utf-8');
    const updated = JSON.parse(raw);

    const upHooks: any[] = updated.hooks?.UserPromptSubmit ?? [];
    const commands = upHooks.flatMap((g: any) => (g.hooks ?? []).map((h: any) => h.command));

    // Old entry should be gone
    expect(commands).not.toContain(oldCommand);

    // Exactly one nexus UserPromptSubmit hook with --semantic
    const nexusHooks = commands.filter((c: string) => typeof c === 'string' && c.includes('context --hook'));
    expect(nexusHooks).toHaveLength(1);
    expect(nexusHooks[0]).toContain('--semantic');
  });
});

// T1.6: injectClaudeHooks is idempotent — running twice yields identical settings
describe('injectClaudeHooks - idempotency (T1.6)', () => {
  it('produces the same settings.json on the second run', async () => {
    await injectClaudeHooks({
      settingsPath,
      hooksDir,
      nexusBin: '/usr/local/bin/nexus',
    });
    const after1 = await readFile(settingsPath, 'utf-8');

    await injectClaudeHooks({
      settingsPath,
      hooksDir,
      nexusBin: '/usr/local/bin/nexus',
    });
    const after2 = await readFile(settingsPath, 'utf-8');

    // Exactly one nexus UserPromptSubmit hook on each run
    const s1 = JSON.parse(after1);
    const s2 = JSON.parse(after2);

    const commands1 = (s1.hooks?.UserPromptSubmit ?? []).flatMap((g: any) => (g.hooks ?? []).map((h: any) => h.command));
    const commands2 = (s2.hooks?.UserPromptSubmit ?? []).flatMap((g: any) => (g.hooks ?? []).map((h: any) => h.command));

    const nexus1 = commands1.filter((c: string) => typeof c === 'string' && c.includes('context --hook'));
    const nexus2 = commands2.filter((c: string) => typeof c === 'string' && c.includes('context --hook'));

    expect(nexus1).toHaveLength(1);
    expect(nexus2).toHaveLength(1);
    expect(nexus1[0]).toEqual(nexus2[0]);
  });
});

// removeStaleContextHooks unit tests
describe('removeStaleContextHooks', () => {
  it('removes entries matching nexusBin + context --hook without --semantic', () => {
    const nexusBin = '/usr/local/bin/nexus';
    const groups = [
      { hooks: [{ type: 'command', command: `${nexusBin} context --hook` }] },
      { hooks: [{ type: 'command', command: 'other-tool --run' }] },
    ];
    const result = removeStaleContextHooks(groups, nexusBin);
    expect(result).toHaveLength(1);
    expect((result[0].hooks[0] as any).command).toBe('other-tool --run');
  });

  it('preserves entries that already have --semantic', () => {
    const nexusBin = '/usr/local/bin/nexus';
    const groups = [
      { hooks: [{ type: 'command', command: `${nexusBin} context --hook --semantic` }] },
    ];
    const result = removeStaleContextHooks(groups, nexusBin);
    expect(result).toHaveLength(1);
  });
});
