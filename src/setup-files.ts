import { randomUUID } from 'crypto';
import { chmod, link, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import { dirname } from 'path';
import { errorMessage } from './error-message.js';

export interface SetupFile {
  path: string;
  contents?: string;
  mode: number;
}

export async function readSetupFile(path: string, defaultMode: number): Promise<SetupFile> {
  const file = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!file) return { path, mode: defaultMode };
  // Replace the target of a dotfile symlink, preserving the link itself.
  if (file.isSymbolicLink()) return readSetupFile(await realpath(path), defaultMode);
  if (!file.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return { path, contents: await readFile(path, 'utf8'), mode: file.mode & 0o777 };
}

async function stageFile(path: string, contents: string, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, { flag: 'wx', mode });
  await chmod(path, mode);
}

export interface SetupChange {
  file: SetupFile;
  contents: string;
  mode?: number;
}

// Stage adjacent files before publishing any change. Keep the previous versions
// until every rename succeeds, so a failed init can be retried safely.
export async function installSetupFiles(changes: SetupChange[]): Promise<void> {
  const staged = changes.map(change => {
    const path = change.file.path + '.' + randomUUID();
    return { ...change, path, backup: path + '.bak' };
  });
  const published: typeof staged = [];
  const cleanup = new Set<string>();
  try {
    for (const { file, contents, mode, path } of staged) {
      cleanup.add(path);
      await stageFile(path, contents, mode ?? file.mode);
    }
    for (const change of staged) {
      const { file, path, backup } = change;
      const current = await readSetupFile(file.path, file.mode);
      if (current.contents !== file.contents || current.mode !== file.mode || current.path !== file.path) {
        throw new Error(`${file.path} changed during setup`);
      }
      if (file.contents !== undefined) {
        await link(file.path, backup);
        cleanup.add(backup);
      }
      await rename(path, file.path);
      published.push(change);
    }
  } catch (error) {
    const recovery: string[] = [];
    for (const { file, contents, backup } of published.reverse()) {
      try {
        if (await readFile(file.path, 'utf8') !== contents) {
          throw new Error(`${file.path} was edited after installation`);
        }
        if (file.contents === undefined) await rm(file.path);
        else await rename(backup, file.path);
      } catch (rollbackError) {
        cleanup.delete(backup);
        const action = file.contents === undefined
          ? `Check ${file.path}.`
          : `Restore ${file.path} from ${backup}.`;
        recovery.push(`Rollback failed: ${errorMessage(rollbackError)}. ${action}`);
      }
    }
    throw new Error([
      `Setup failed: ${errorMessage(error)}.`,
      ...recovery,
      'Check permissions and rerun nexus init.',
    ].join(' '));
  } finally {
    await Promise.all([...cleanup].map(path => rm(path, { force: true }).catch(() => {})));
  }
}
