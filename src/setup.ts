import { readFile, writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { homedir } from 'os';
import { existsSync } from 'fs';
import { spawnSync } from 'child_process';

const CLAUDE_SETTINGS_PATH = join(homedir(), '.claude', 'settings.json');

function resolveNexusBin(): string {
  const result = spawnSync('which', ['nexus'], { encoding: 'utf-8' });
  const resolved = result.stdout?.trim();
  return resolved || process.argv[1];
}

export interface HookInjectionResult {
  injected: string[];
  skipped: string[];
}

export interface GitHookResult {
  configured: boolean;
  alreadySet: boolean;
}

function hasHookCommand(groups: any[], command: string): boolean {
  for (const group of groups) {
    for (const h of group.hooks ?? []) {
      if (h.type === 'command' && h.command === command) return true;
    }
  }
  return false;
}

export async function injectClaudeHooks(): Promise<HookInjectionResult> {
  const result: HookInjectionResult = { injected: [], skipped: [] };
  const nexusBin = resolveNexusBin();

  let settings: any = {};
  if (existsSync(CLAUDE_SETTINGS_PATH)) {
    settings = JSON.parse(await readFile(CLAUDE_SETTINGS_PATH, 'utf-8'));
  }

  if (!settings.hooks) settings.hooks = {};

  const hookDefs = [
    {
      event: 'UserPromptSubmit',
      command: `${nexusBin} context --hook`,
      label: 'UserPromptSubmit → memory context injection',
    },
    {
      event: 'SessionStart',
      command: `${nexusBin} episode list -n 3 --verbose --hook`,
      label: 'SessionStart → recent episodes injection',
    },
  ];

  for (const def of hookDefs) {
    const existing: any[] = settings.hooks[def.event] ?? [];
    if (hasHookCommand(existing, def.command)) {
      result.skipped.push(def.label);
      continue;
    }
    settings.hooks[def.event] = [
      ...existing,
      { hooks: [{ type: 'command', command: def.command }] },
    ];
    result.injected.push(def.label);
  }

  await mkdir(join(homedir(), '.claude'), { recursive: true });
  await writeFile(CLAUDE_SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf-8');

  return result;
}

export function configureGitHooks(repoRoot: string): GitHookResult {
  const check = spawnSync('git', ['-C', repoRoot, 'config', 'core.hooksPath'], { encoding: 'utf-8' });
  const current = check.stdout?.trim();
  if (current === '.githooks') return { configured: false, alreadySet: true };

  const set = spawnSync('git', ['-C', repoRoot, 'config', 'core.hooksPath', '.githooks'], { encoding: 'utf-8' });
  return { configured: set.status === 0, alreadySet: false };
}
