import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BuildInfo {
  version: string;
  revision: string;
  dirty: boolean;
  builtAt?: string;
  display: string;
}

interface GeneratedBuildInfo {
  version: string;
  revision: string;
  dirty: boolean;
  builtAt?: string;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILD_INPUTS = ['package.json', 'pnpm-lock.yaml', 'src', 'scripts', 'tsconfig.json', 'tsconfig.migrations.json'];

function packageVersion(): string {
  const parsed = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version?: unknown };
  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    throw new Error('package.json has no valid version.');
  }
  return parsed.version;
}

function generatedBuildInfo(version: string): GeneratedBuildInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(new URL('./build-info.json', import.meta.url), 'utf8')) as GeneratedBuildInfo;
    return parsed.version === version && typeof parsed.revision === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function git(args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function formatRuntimeVersion(version: string, revision: string, dirty: boolean): string {
  if (!revision) return version;
  return `${version}+g${revision}${dirty ? '.dirty' : ''}`;
}

function normalizeRevision(value: string): string {
  return value.replace(/^g/, '').replace(/[^0-9A-Za-z-]/g, '-').slice(0, 40);
}

export const PACKAGE_VERSION = packageVersion();
const generated = generatedBuildInfo(PACKAGE_VERSION);
const explicitRevision = process.env.NEXUS_BUILD_REVISION ||
  process.env.NEXUS_BUILD_ID ||
  process.env.GITHUB_SHA;
const revision = normalizeRevision(
  explicitRevision || generated?.revision || git(['rev-parse', '--short=12', 'HEAD']),
);
const dirty = explicitRevision
  ? process.env.NEXUS_BUILD_DIRTY === 'true'
  : generated?.dirty ?? Boolean(git(['status', '--porcelain', '--untracked-files=normal', '--', ...BUILD_INPUTS]));

export const BUILD_INFO: BuildInfo = {
  version: PACKAGE_VERSION,
  revision,
  dirty,
  ...(generated?.builtAt ? { builtAt: generated.builtAt } : {}),
  display: formatRuntimeVersion(PACKAGE_VERSION, revision, dirty),
};
export const RUNTIME_VERSION = BUILD_INFO.display;
