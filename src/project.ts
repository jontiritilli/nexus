import { homedir } from 'os';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import type { Tier } from './vault.js';

export function normalizeProjectId(project: string): string {
  const trimmed = project.trim();
  const name = isAbsolute(trimmed)
    ? trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
    : trimmed;
  return name
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function sameProject(left: string, right: string): boolean {
  return normalizeProjectId(left) === normalizeProjectId(right);
}

export function deriveProjectFromCwd(cwd: string): {
  project: string;
  tier: Tier;
} {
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
