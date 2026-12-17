import { errorMessage } from './error-message.js';
import { type SetupChange, readSetupFile, installSetupFiles } from './setup-files.js';
import { join } from 'path';
import { homedir } from 'os';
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

interface HookEntry {
  type?: string;
  command?: string;
  [key: string]: unknown;
}

interface HookGroup {
  hooks: HookEntry[];
  [key: string]: unknown;
}

interface ClaudeSettings {
  hooks?: Record<string, HookGroup[]>;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSettings(contents: string): ClaudeSettings {
  // Do not print parse errors containing fragments of settings or credentials.
  let settings: unknown;
  try {
    settings = JSON.parse(contents);
  } catch {
    throw new Error('Invalid Claude settings JSON');
  }
  if (!isRecord(settings)) throw new Error('Expected a Claude settings object');
  if (settings.hooks !== undefined) {
    if (!isRecord(settings.hooks)) throw new Error('Expected a Claude hooks object');
    for (const event of ['UserPromptSubmit', 'Stop', 'SessionStart']) {
      const groups = settings.hooks[event];
      if (groups === undefined) continue;
      if (!Array.isArray(groups) || groups.some(group =>
        !isRecord(group) || !Array.isArray(group.hooks) || !group.hooks.every(isRecord)
      )) {
        throw new Error(`Invalid hook groups for ${event}`);
      }
    }
  }
  return settings;
}

function shellPath(path: string): string {
  if (/^[\w./@+-]+$/.test(path)) return path;
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

// Only match complete generated invocations. Wrappers, custom flags and other
// programs with names such as nexus-helper must survive an upgrade.
function isNexusCommand(command: string, args: string, binary: string): boolean {
  if (!command.endsWith(' ' + args)) return false;
  const executable = command.slice(0, -args.length - 1);
  if (executable === binary || executable === shellPath(binary)) return true;
  if (executable.startsWith("'") && executable.endsWith("'")) {
    const path = executable.slice(1, -1).replaceAll("'\\''", '');
    return path.startsWith('/') && path.endsWith('/nexus') && !path.includes("'");
  }
  return /^(?:nexus|\/[\w./@+-]*\/nexus|"\/[^"]*\/nexus")$/.test(executable);
}

function installCommand(groups: HookGroup[], command: string, isManaged: (value: string) => boolean): boolean {
  // A matcher can intentionally restrict a command to a single session event.
  // Keep the current entry in each matcher, preserving its timeout and order.
  const retained = new Map<unknown, HookEntry>();
  const duplicates = new Set<HookEntry>();
  for (const group of groups) {
    for (const hook of group.hooks) {
      if (hook.type !== 'command' || typeof hook.command !== 'string' || !isManaged(hook.command)) continue;
      const previous = retained.get(group.matcher);
      if (!previous) {
        retained.set(group.matcher, hook);
      } else if (previous.command !== command && hook.command === command) {
        duplicates.add(previous);
        retained.set(group.matcher, hook);
      } else {
        duplicates.add(hook);
      }
    }
  }
  if (!retained.size) {
    groups.push({ hooks: [{ type: 'command', command }] });
    return true;
  }

  let updated = false;
  for (const hook of retained.values()) {
    if (hook.command === command) continue;
    hook.command = command;
    updated = true;
  }
  if (!duplicates.size) return updated;
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i];
    if (group.hooks.length === 0) continue;
    group.hooks = group.hooks.filter(hook => !duplicates.has(hook));
    if (group.hooks.length === 0) groups.splice(i, 1);
  }
  return true;
}

export function buildStopHookScript(nexusBin: string): string {
  const binary = shellPath(nexusBin);
  return `#!/usr/bin/env bash
# nexus-stop.sh — Stop hook: decay weights and extract memories from transcript.
set -euo pipefail

if ! command -v ${binary} &>/dev/null; then
  exit 0
fi

# Capture the Stop event JSON from stdin before anything else consumes it
STOP_EVENT=$(cat)

# Decay: run inline. Skip memories decayed within the last 20 hours.
${binary} decay >/dev/null 2>&1 || true

# Extract: calls Claude, run in background so the hook exits immediately.
if [[ -n "$STOP_EVENT" ]]; then
  echo "$STOP_EVENT" | ${binary} extract --hook >/dev/null 2>&1 &
fi

exit 0
`;
}

async function readClaudeSettings(path = CLAUDE_SETTINGS_PATH) {
  const file = await readSetupFile(path, 0o600);
  try {
    return { file, settings: parseSettings(file.contents ?? '{}') };
  } catch (error) {
    throw new Error(`${errorMessage(error)} in ${path}. Repair the file and rerun nexus init.`);
  }
}

interface HookOptions {
  settingsPath?: string;
  hooksDir?: string;
  nexusBin?: string;
}

export async function prepareClaudeHooks(opts?: HookOptions) {
  const result: HookInjectionResult = { injected: [], skipped: [] };
  const nexusBin = opts?.nexusBin ?? resolveNexusBin();
  const { file, settings } = await readClaudeSettings(opts?.settingsPath);
  const stopHookPath = join(opts?.hooksDir ?? CLAUDE_HOOKS_DIR, 'nexus-stop.sh');
  const script = await readSetupFile(stopHookPath, 0o755);
  const scriptContents = buildStopHookScript(nexusBin);
  const updateScript = script.contents !== scriptContents || !(script.mode & 0o100);
  const scriptLabel = 'Stop hook script → ~/.claude/hooks/nexus-stop.sh';
  if (updateScript) result.injected.push(scriptLabel);
  else result.skipped.push(scriptLabel);

  const hooks = (settings.hooks ??= {});
  const hookDefs = [
    {
      event: 'UserPromptSubmit',
      args: `context --hook --semantic`,
      label: 'UserPromptSubmit → memory context injection',
    },
    {
      event: 'Stop',
      args: undefined,
      label: 'Stop → decay + extract in background',
    },
    {
      event: 'SessionStart',
      args: `episode list -n 3 --verbose --hook`,
      label: 'SessionStart → recent episodes injection',
    },
    {
      event: 'SessionStart',
      args: `session-start`,
      label: 'SessionStart → resend memories after /clear or compaction',
    },
    {
      event: 'SessionStart',
      args: `dream --if-due --background`,
      label: 'SessionStart → background dream pass when idle and due',
    },
  ];

  let updateSettings = false;
  for (const { event, args, label } of hookDefs) {
    const groups = (hooks[event] ??= []);
    const command = args ? `${shellPath(nexusBin)} ${args}` : shellPath(stopHookPath);
    const changed = installCommand(groups, command, value => {
      if (!args) return value === command || value === stopHookPath;
      return isNexusCommand(value, args, nexusBin)
        || (event === 'UserPromptSubmit' && isNexusCommand(value, 'context --hook', nexusBin));
    });
    if (changed) {
      updateSettings = true;
      result.injected.push(label);
    } else {
      result.skipped.push(label);
    }
  }

  // Publish the script before registering the hook that calls it.
  const changes: SetupChange[] = [];
  if (updateScript) changes.push({ file: script, contents: scriptContents, mode: script.mode | 0o100 });
  if (updateSettings) changes.push({ file, contents: JSON.stringify(settings, null, 2) });
  return { result, changes };
}

export async function injectClaudeHooks(opts?: HookOptions): Promise<HookInjectionResult> {
  const { result, changes } = await prepareClaudeHooks(opts);
  await installSetupFiles(changes);
  return result;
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
