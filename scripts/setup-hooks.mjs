import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  // An unset key is the only expected failure.
  if (result.status === 1 && args.includes('--get')) return undefined;
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Git command failed');
  return result.stdout.trimEnd();
}

function configureHooks() {
  const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  if (realpathSync(git('rev-parse', '--show-toplevel')) !== root) {
    throw new Error('Run pnpm setup:hooks in the Nexus checkout.');
  }
  git('ls-files', '--error-unmatch', '--', '.githooks/post-checkout', '.githooks/post-merge');

  // Include global and inherited values before writing a repository-local override.
  const current = git('config', '--get', 'core.hooksPath');
  if (current === '.githooks') {
    console.log('Git hooks already configured for .githooks');
    return;
  }
  if (current !== undefined) {
    throw new Error(`Existing core.hooksPath (${current}) conflicts with .githooks. Inspect git config --show-origin --get core.hooksPath.`);
  }

  git('config', '--local', 'core.hooksPath', '.githooks');
  console.log('Configured .githooks for this Nexus checkout');
}

try {
  configureHooks();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
