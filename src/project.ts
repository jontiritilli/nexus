import { execFileSync } from 'child_process';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import type { Tier } from './vault.js';

const ALIASES_FILE = join('_config', 'project-aliases.json');

// Old project ID -> canonical ID, loaded from the vault by readAllMemories and
// the audit. Empty until a vault has been read, which leaves IDs unchanged.
let projectAliases = new Map<string, string>();

export function slugifyProject(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function normalizeProjectId(project: string): string {
  const trimmed = project.trim();
  const name = isAbsolute(trimmed)
    ? trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
    : trimmed;
  const id = slugifyProject(name);
  return projectAliases.get(id) ?? id;
}

export function setProjectAliases(aliases: Map<string, string>): void {
  projectAliases = aliases;
}

export function loadProjectAliases(vaultPath: string): Map<string, string> {
  const aliases = new Map<string, string>();
  try {
    const parsed = JSON.parse(readFileSync(join(vaultPath, ALIASES_FILE), 'utf-8')) as {
      aliases?: Record<string, unknown>;
    };
    for (const [from, to] of Object.entries(parsed.aliases ?? {})) {
      const oldId = slugifyProject(from);
      const newId = typeof to === 'string' ? slugifyProject(to) : '';
      if (oldId && newId && oldId !== newId) aliases.set(oldId, newId);
    }
  } catch {
    // No alias file, or an unreadable one: IDs stay as derived.
  }
  setProjectAliases(aliases);
  return aliases;
}

/** Record that `from` now resolves to `to`. Chains collapse so lookups stay one hop. */
export function addProjectAlias(vaultPath: string, from: string, to: string): void {
  const oldId = slugifyProject(from);
  const newId = slugifyProject(to);
  if (!oldId || !newId || oldId === newId) return;
  const aliases = loadProjectAliases(vaultPath);
  for (const [key, target] of aliases) if (target === oldId) aliases.set(key, newId);
  aliases.set(oldId, newId);
  const file = join(vaultPath, ALIASES_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify({ aliases: Object.fromEntries(aliases) }, null, 2)}\n`);
  renameSync(temp, file);
  setProjectAliases(aliases);
}

/** The alias file as written, without normalization. Malformed entries are kept so audits can see them. */
export function readRawProjectAliases(vaultPath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(join(vaultPath, ALIASES_FILE), 'utf-8')) as { aliases?: unknown };
    const aliases = parsed.aliases;
    return aliases && typeof aliases === 'object' && !Array.isArray(aliases) ? { ...(aliases as Record<string, unknown>) } : {};
  } catch {
    return {};
  }
}

/**
 * Drop one alias entry by its key as written in the file. Rewrites the file
 * atomically, and deletes it when no entries remain. Returns false when the
 * entry is absent.
 */
export function removeProjectAlias(vaultPath: string, alias: string): boolean {
  const aliases = readRawProjectAliases(vaultPath);
  if (!Object.prototype.hasOwnProperty.call(aliases, alias)) return false;
  delete aliases[alias];
  const file = join(vaultPath, ALIASES_FILE);
  if (Object.keys(aliases).length === 0) {
    unlinkSync(file);
  } else {
    const temp = `${file}.tmp-${process.pid}`;
    writeFileSync(temp, `${JSON.stringify({ aliases }, null, 2)}\n`);
    renameSync(temp, file);
  }
  loadProjectAliases(vaultPath);
  return true;
}

/** `git@github.com:acme/Nexus.git`, `https://host/acme/nexus` -> `nexus`. */
export function projectIdFromRemoteUrl(url: string): string {
  const path = url.trim().replace(/[\\/]+$/, '');
  const name = path.split(/[\\/:]/).filter(Boolean).at(-1) ?? '';
  return slugifyProject(name);
}

const remoteCache = new Map<string, string>();

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 2000,
  }).trim();
}

/** Project ID from the repo's `origin` remote (else its first remote); '' when there is none. */
export function gitRemoteProjectId(dir: string): string {
  const key = resolve(dir);
  const cached = remoteCache.get(key);
  if (cached !== undefined) return cached;
  let id = '';
  try {
    const names = git(key, ['remote']).split('\n').map((name) => name.trim()).filter(Boolean).sort();
    const remote = names.includes('origin') ? 'origin' : names[0];
    if (remote) id = projectIdFromRemoteUrl(git(key, ['config', '--get', `remote.${remote}.url`]));
  } catch {
    // Not a git repo, git missing, or no remote.
  }
  remoteCache.set(key, id);
  return id;
}

export function sameProject(left: string, right: string): boolean {
  return normalizeProjectId(left) === normalizeProjectId(right);
}

export function deriveProjectFromCwd(cwd: string): {
  project: string;
  tier: Tier;
} {
  const remoteId = normalizeProjectId(gitRemoteProjectId(cwd));
  if (remoteId) return { project: remoteId, tier: 'project' };

  const devRoot = join(homedir(), 'dev');
  const path = relative(devRoot, resolve(cwd));
  const insideDevRoot = path !== '' && path !== '..' && !path.startsWith(`..${sep}`);
  if (!insideDevRoot) return { project: '', tier: 'global' };

  const project = normalizeProjectId(path.split(sep)[0]);
  return project ? { project, tier: 'project' } : { project: '', tier: 'global' };
}

export function projectFromHookInput(
  raw: string,
  fallbackCwd = process.cwd(),
): string {
  try {
    const input = JSON.parse(raw) as { cwd?: unknown };
    const cwd = typeof input.cwd === 'string' ? input.cwd : fallbackCwd;
    return deriveProjectFromCwd(cwd).project;
  } catch {
    return deriveProjectFromCwd(fallbackCwd).project;
  }
}
