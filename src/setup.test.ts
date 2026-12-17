import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'fs/promises';
import { execFileSync, spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { injectClaudeHooks, prepareClaudeHooks } from './setup.js';
import { installSetupFiles } from './setup-files.js';

vi.mock('fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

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

describe('hook installation', () => {
  const nexusBin = '/new/bin/nexus';
  const command = (value: string) => ({ type: 'command', command: value });
  const current = command(nexusBin + ' context --hook --semantic');

  it('updates only the obsolete command in a mixed group, preserving order and metadata', async () => {
    const siblings = [
      command('nexus-helper context --hook'),
      command('/bin/nexus-other context --hook'),
      command('echo /old/nexus context --hook'),
      command('/bin/nexus context --hook --custom'),
      command('nexus context --hook && run-another-command'),
      { type: 'prompt', prompt: 'nexus context --hook' },
    ];
    const stale = { ...command('/old/nexus context --hook'), timeout: 10 };
    const hooks = [siblings[0], stale, ...siblings.slice(1)];
    const group = { matcher: 'custom', hooks };
    await writeFile(settingsPath, JSON.stringify({ env: { K: 'V' }, hooks: { UserPromptSubmit: [group] } }));
    await injectClaudeHooks({ settingsPath, hooksDir, nexusBin });
    const updated = JSON.parse(await readFile(settingsPath, 'utf8'));
    expect(updated.env).toEqual({ K: 'V' });
    expect(updated.hooks.UserPromptSubmit).toEqual([{
      matcher: 'custom',
      hooks: [siblings[0], { ...current, timeout: 10 }, ...siblings.slice(1)],
    }]);
  });

  it('retains the existing current entry when a stale command and duplicates also exist', async () => {
    const preferred = { hooks: [{ ...current, timeout: 15 }] };
    const sibling = command('other-tool --run');
    const groups = [
      { hooks: [command('nexus context --hook'), sibling] },
      preferred,
      { hooks: [current] },
    ];
    await writeFile(settingsPath, JSON.stringify({ hooks: { UserPromptSubmit: groups } }));
    await injectClaudeHooks({ settingsPath, hooksDir, nexusBin });
    const updated = JSON.parse(await readFile(settingsPath, 'utf8'));
    expect(updated.hooks.UserPromptSubmit).toEqual([{ hooks: [sibling] }, preferred]);
  });

  it('keeps separate session start matchers when migrating a command', async () => {
    const target = command(nexusBin + ' session-start');
    const startup = { matcher: 'startup', hooks: [target] };
    const clear = { matcher: 'clear', hooks: [command('/old/nexus session-start')] };
    const groups = [startup, clear, { matcher: 'startup', hooks: [target] }];
    await writeFile(settingsPath, JSON.stringify({ hooks: { SessionStart: groups } }));
    await injectClaudeHooks({ settingsPath, hooksDir, nexusBin });
    const { hooks } = JSON.parse(await readFile(settingsPath, 'utf8'));
    expect(hooks.SessionStart.slice(0, 2)).toEqual([startup, { matcher: 'clear', hooks: [target] }]);
    expect(hooks.SessionStart).toHaveLength(4);
  });

  it('replaces all generated binary paths without adding a second copy', async () => {
    const options = { settingsPath, hooksDir };
    const oldDir = join(tempDir, "old dir's bin");
    const previous = { ...options, nexusBin: join(oldDir, 'nexus') };
    await mkdir(oldDir);
    await writeFile(previous.nexusBin, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    await injectClaudeHooks(previous);
    expect((await injectClaudeHooks(previous)).injected).toEqual([]);
    const initial = JSON.parse(await readFile(settingsPath, 'utf8'));
    const hook = initial.hooks.UserPromptSubmit[0].hooks[0].command;
    expect(execFileSync('/bin/sh', ['-c', hook], { encoding: 'utf8' }).trim()).toBe('context --hook --semantic');
    await injectClaudeHooks({ ...options, nexusBin });
    const raw = await readFile(settingsPath, 'utf8');
    expect(raw).not.toContain('old dir');
    const { hooks } = JSON.parse(raw);
    expect(hooks.UserPromptSubmit).toEqual([{ hooks: [current] }]);
    expect(hooks.Stop).toHaveLength(1);
    expect(hooks.SessionStart).toHaveLength(3);
    expect((await injectClaudeHooks({ ...options, nexusBin })).injected).toEqual([]);
  });

  it.each(['{', 'null', '[]', '{"hooks":[]}', '{"hooks":{"Stop":[{"hooks":"oops"}]}}'])(
    'rejects malformed settings before modifying hook files (%s)',
    async raw => {
      await writeFile(settingsPath, raw);
      await expect(injectClaudeHooks({ settingsPath, hooksDir, nexusBin })).rejects.toThrow('settings.json');
      expect(await readFile(settingsPath, 'utf8')).toBe(raw);
      expect(await readdir(tempDir)).toEqual(['settings.json']);
    },
  );

  it('retains a settings symlink and private permissions', async () => {
    const target = join(tempDir, 'original.json');
    await writeFile(target, '{}', { mode: 0o600 });
    await symlink(target, settingsPath);
    await injectClaudeHooks({ settingsPath, hooksDir, nexusBin });
    expect((await lstat(settingsPath)).isSymbolicLink()).toBe(true);
    expect((await lstat(target)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(target, 'utf8')).hooks.Stop).toHaveLength(1);
  });

  it('does not overwrite intervening settings edits', async () => {
    const { changes } = await prepareClaudeHooks({ settingsPath, hooksDir, nexusBin });
    await writeFile(settingsPath, '{"theme":"dark"}');
    await expect(installSetupFiles(changes)).rejects.toThrow('changed during setup');
    expect(await readFile(settingsPath, 'utf8')).toBe('{"theme":"dark"}');
    expect(await readdir(hooksDir)).toEqual([]);
  });

  it('rolls back an updated script on a failed settings rename, and can retry', async () => {
    const script = join(hooksDir, 'nexus-stop.sh');
    await injectClaudeHooks({ settingsPath, hooksDir, nexusBin: '/old/nexus' });
    const beforeSettings = await readFile(settingsPath);
    const beforeScript = await readFile(script);
    const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    vi.mocked(rename).mockImplementationOnce(fs.rename).mockRejectedValueOnce(new Error('write failed'));
    await expect(injectClaudeHooks({ settingsPath, hooksDir, nexusBin })).rejects.toThrow('rerun nexus init');
    expect(await readFile(settingsPath)).toEqual(beforeSettings);
    expect(await readFile(script)).toEqual(beforeScript);
    expect(await readdir(hooksDir)).toEqual(['nexus-stop.sh']);
    await injectClaudeHooks({ settingsPath, hooksDir, nexusBin });
    expect(await readFile(script, 'utf8')).toContain(nexusBin);
  });
});

describe('contributor setup:hooks command', () => {
  function options() {
    return {
      cwd: tempDir,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: join(tempDir, 'global.gitconfig'),
        GIT_CONFIG_NOSYSTEM: '1',
      },
      encoding: 'utf8' as const,
    };
  }

  function git(...args: string[]) {
    return execFileSync('git', args, { ...options(), stdio: 'pipe' }).trim();
  }

  function configure() {
    return spawnSync(process.execPath, ['scripts/setup-hooks.mjs'], options());
  }

  beforeEach(async () => {
    git('init', '--quiet');
    const script = 'scripts/setup-hooks.mjs';
    await mkdir(join(tempDir, 'scripts'));
    await copyFile(script, join(tempDir, script));
    await mkdir(join(tempDir, '.githooks'));
    for (const name of ['post-checkout', 'post-merge']) {
      await writeFile(join(tempDir, '.githooks', name), '#!/bin/sh\n', { mode: 0o755 });
    }
    git('add', '.githooks');
  });

  it('configures only this checkout and can be rerun', () => {
    expect(configure().status).toBe(0);
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe('.githooks');
    expect(configure().stdout).toContain('already configured');
    expect(git('config', '--get-all', 'core.hooksPath')).toBe('.githooks');
  });

  it.each(['--local', '--global'])('preserves a conflicting %s hook path', scope => {
    git('config', scope, 'core.hooksPath', 'team-hooks');
    const result = configure();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('team-hooks');
    expect(git('config', '--get-all', 'core.hooksPath')).toBe('team-hooks');
  });

  it('refuses to target another repository', () => {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts/setup-hooks.mjs')], options());
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Nexus checkout');
    expect(git('config', '--local', '--list')).not.toContain('core.hookspath');
  });
});
