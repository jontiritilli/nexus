import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const BUILD_INPUTS = ['package.json', 'pnpm-lock.yaml', 'src', 'scripts', 'tsconfig.json', 'tsconfig.migrations.json'];

function git(args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

const revision = (
  process.env.NEXUS_BUILD_REVISION ||
  process.env.NEXUS_BUILD_ID ||
  process.env.GITHUB_SHA ||
  git(['rev-parse', '--short=12', 'HEAD'])
).replace(/^g/, '').replace(/[^0-9A-Za-z-]/g, '-').slice(0, 40);
const dirty = process.env.NEXUS_BUILD_DIRTY
  ? process.env.NEXUS_BUILD_DIRTY === 'true'
  : Boolean(git(['status', '--porcelain', '--untracked-files=normal', '--', ...BUILD_INPUTS]));

writeFileSync(resolve(root, 'dist', 'build-info.json'), `${JSON.stringify({
  version: packageJson.version,
  revision,
  dirty,
  builtAt: new Date().toISOString(),
}, null, 2)}\n`);
