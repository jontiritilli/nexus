import { readFile, writeFile, mkdir, chmod } from 'fs/promises';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { existsSync } from 'fs';
import { spawnSync } from 'child_process';

const CLAUDE_SETTINGS_PATH = join(homedir(), '.claude', 'settings.json');
const CLAUDE_HOOKS_DIR = join(homedir(), '.claude', 'hooks');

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

interface HookEntry {
  type?: string;
  command?: string;
  [key: string]: unknown;
}

interface HookGroup {
  hooks?: HookEntry[];
  [key: string]: unknown;
}

interface ClaudeSettings {
  hooks?: Record<string, HookGroup[]>;
  [key: string]: unknown;
}

function hasHookCommand(groups: HookGroup[], command: string): boolean {
  for (const group of groups) {
    for (const h of group.hooks ?? []) {
      if (h.type === 'command' && h.command === command) return true;
    }
  }
  return false;
}

/**
 * Remove stale nexus context --hook entries (without --semantic) from a
 * UserPromptSubmit hook group list. Preserves entries that already have
 * the current --semantic flag so the function stays idempotent.
 *
 * Matches on path pattern (`/nexus` or the resolved nexusBin) rather than
 * exact binary path, so the migration survives installs at different locations.
 */
export function removeStaleContextHooks(groups: HookGroup[], nexusBin: string): HookGroup[] {
  return groups.filter((group) => {
    const stale = (group.hooks ?? []).some(
      (h) =>
        h.type === 'command' &&
        typeof h.command === 'string' &&
        h.command.includes('context --hook') &&
        !h.command.includes('--semantic') &&
        (h.command.includes('/nexus') || h.command.startsWith(nexusBin) || h.command.includes(' nexus ')),
    );
    return !stale;
  });
}

export function buildStopHookScript(nexusBin: string): string {
  return `#!/usr/bin/env bash
# nexus-stop.sh — Stop hook: decay weights and extract memories from transcript.
set -euo pipefail

if ! command -v ${nexusBin} &>/dev/null; then
  exit 0
fi

# Capture the Stop event JSON from stdin before anything else consumes it
STOP_EVENT=$(cat)

# Decay: fast file I/O, run inline. Skips memories touched within 20 hours.
${nexusBin} decay >/dev/null 2>&1 || true

# Extract: calls Claude, run in background so the hook exits immediately.
if [[ -n "$STOP_EVENT" ]]; then
  echo "$STOP_EVENT" | ${nexusBin} extract --hook >/dev/null 2>&1 &
fi

exit 0
`;
}

async function ensureStopHookScript(
  nexusBin: string,
  stopHookPath: string,
): Promise<boolean> {
  await mkdir(dirname(stopHookPath), { recursive: true });
  const script = buildStopHookScript(nexusBin);
  const existing = existsSync(stopHookPath)
    ? await readFile(stopHookPath, 'utf-8')
    : null;
  if (existing === script) return false; // already up to date
  await writeFile(stopHookPath, script, 'utf-8');
  await chmod(stopHookPath, 0o755);
  return true;
}

export async function injectClaudeHooks(opts?: {
  settingsPath?: string;
  hooksDir?: string;
  nexusBin?: string;
}): Promise<HookInjectionResult> {
  const result: HookInjectionResult = { injected: [], skipped: [] };
  const nexusBin = opts?.nexusBin ?? resolveNexusBin();
  const resolvedSettingsPath = opts?.settingsPath ?? CLAUDE_SETTINGS_PATH;
  const stopHookPath = join(opts?.hooksDir ?? CLAUDE_HOOKS_DIR, 'nexus-stop.sh');

  // Write (or update) the stop hook shell script
  const stopHookWritten = await ensureStopHookScript(nexusBin, stopHookPath);
  if (stopHookWritten) {
    result.injected.push('Stop hook script → ~/.claude/hooks/nexus-stop.sh');
  } else {
    result.skipped.push('Stop hook script → ~/.claude/hooks/nexus-stop.sh');
  }

  let settings: ClaudeSettings = {};
  if (existsSync(resolvedSettingsPath)) {
    settings = JSON.parse(await readFile(resolvedSettingsPath, 'utf-8'));
  }

  const hooks = (settings.hooks ??= {});

  const hookDefs = [
    {
      event: 'UserPromptSubmit',
      command: `${nexusBin} context --hook --semantic`,
      label: 'UserPromptSubmit → memory context injection',
    },
    {
      event: 'Stop',
      command: stopHookPath,
      label: 'Stop → decay + extract in background',
    },
    {
      event: 'SessionStart',
      command: `${nexusBin} episode list -n 3 --verbose --hook`,
      label: 'SessionStart → recent episodes injection',
    },
    {
      event: 'SessionStart',
      command: `${nexusBin} session-start`,
      label: 'SessionStart → resend memories after /clear or compaction',
    },
    {
      event: 'SessionStart',
      command: `${nexusBin} dream --if-due --background`,
      label: 'SessionStart → background dream pass when idle and due',
    },
  ];

  for (const def of hookDefs) {
    let existing: HookGroup[] = hooks[def.event] ?? [];

    // Migrate stale UserPromptSubmit entries (context --hook without --semantic)
    if (def.event === 'UserPromptSubmit') {
      const cleaned = removeStaleContextHooks(existing, nexusBin);
      if (cleaned.length !== existing.length) {
        hooks[def.event] = cleaned;
      }
      existing = hooks[def.event] ?? [];
    }

    if (hasHookCommand(existing, def.command)) {
      result.skipped.push(def.label);
      continue;
    }
    hooks[def.event] = [
      ...existing,
      { hooks: [{ type: 'command', command: def.command }] },
    ];
    result.injected.push(def.label);
  }

  await mkdir(dirname(resolvedSettingsPath), { recursive: true });
  await writeFile(resolvedSettingsPath, JSON.stringify(settings, null, 2), 'utf-8');

  return result;
}

export function configureGitHooks(repoRoot: string): GitHookResult {
  const check = spawnSync('git', ['-C', repoRoot, 'config', 'core.hooksPath'], { encoding: 'utf-8' });
  const current = check.stdout?.trim();
  if (current === '.githooks') return { configured: false, alreadySet: true };

  const set = spawnSync('git', ['-C', repoRoot, 'config', 'core.hooksPath', '.githooks'], { encoding: 'utf-8' });
  return { configured: set.status === 0, alreadySet: false };
}

export async function checkTokExtraction(): Promise<boolean> {
  try {
    const which = spawnSync('which', ['tok'], { encoding: 'utf-8' });
    if (!which.stdout?.trim()) return false;
    const status = spawnSync('tok', ['memory', 'status'], { encoding: 'utf-8' });
    const output = (status.stdout ?? '').toLowerCase();
    return output.includes('extraction: true') || output.includes('extraction: on') || output.includes('extract: true');
  } catch {
    return false;
  }
}
