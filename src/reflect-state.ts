import { mkdir, readFile, rename, writeFile, unlink } from 'fs/promises';
import { dirname, join } from 'path';
import { randomBytes } from 'crypto';

/**
 * What reflect has already reviewed (N7 WP-G, D10). A derived file: deleting it
 * or corrupting it only costs one full pass, never data.
 */
export interface ReflectState {
  version: 1;
  /** Revision of each memory the last time a model batch containing it got a usable answer. */
  revisions: Record<string, string>;
  /** When the last full (non-incremental, unfiltered, fully answered) pass finished. */
  lastFullAt?: string;
}

export function reflectStatePath(vaultPath: string): string {
  return join(vaultPath, '_provenance', 'reflect-state.json');
}

/** Read the state. A missing, unreadable, or malformed file counts as missing (null). */
export async function readReflectState(vaultPath: string): Promise<ReflectState | null> {
  try {
    const parsed = JSON.parse(await readFile(reflectStatePath(vaultPath), 'utf-8')) as Partial<ReflectState> | null;
    if (!parsed || parsed.version !== 1 || !parsed.revisions || typeof parsed.revisions !== 'object' || Array.isArray(parsed.revisions)) {
      return null;
    }
    const revisions: Record<string, string> = {};
    for (const [id, revision] of Object.entries(parsed.revisions)) {
      if (typeof revision === 'string') revisions[id] = revision;
    }
    const lastFullAt = typeof parsed.lastFullAt === 'string' && Number.isFinite(Date.parse(parsed.lastFullAt))
      ? parsed.lastFullAt
      : undefined;
    return { version: 1, revisions, ...(lastFullAt ? { lastFullAt } : {}) };
  } catch {
    return null;
  }
}

/** Write atomically: a temp file in the same directory, then rename. */
export async function writeReflectState(vaultPath: string, state: ReflectState): Promise<void> {
  const path = reflectStatePath(vaultPath);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', 'utf-8');
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Ids whose revision differs from the recorded one, or that were never recorded. */
export function selectDirty<T extends { id: string }>(
  memories: T[],
  state: ReflectState | null,
  revisionOf: (memory: T) => string,
): T[] {
  if (!state) return [...memories];
  return memories.filter((memory) => state.revisions[memory.id] !== revisionOf(memory));
}

/** True when a forced full pass is due: the last one is over `days` old. 0 means never. */
export function fullRescanDue(state: ReflectState | null, days: number, nowMs = Date.now()): boolean {
  if (!(days > 0)) return false;
  if (!state?.lastFullAt) return true;
  return nowMs - Date.parse(state.lastFullAt) > days * 86_400_000;
}
