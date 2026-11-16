import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * What one host session has already been given. Every injection stays in the
 * conversation, so sending the same memory or core card again each turn only
 * grows the context. This remembers what was sent so later turns send only
 * what is new.
 */
export interface SessionInjectionState {
  /** Memories already injected into this session's context. */
  memoryIds: string[];
  /** Fingerprint of the core card already injected in full. */
  cardHash?: string;
  updatedAt: string;
}

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function sessionInjectionDir(): string {
  return process.env.NEXUS_SESSION_DIR ?? join(homedir(), '.nexus', 'sessions');
}

function statePath(sessionId: string, dir: string): string | undefined {
  // The ID names a file, so anything that is not a plain identifier is refused.
  return SAFE_SESSION_ID.test(sessionId) ? join(dir, `${sessionId}.json`) : undefined;
}

export function hashCard(lines: Array<{ prefix: string; text: string }>): string {
  return createHash('sha256').update(JSON.stringify(lines.map((line) => [line.prefix, line.text]))).digest('hex').slice(0, 16);
}

/** An unreadable, missing, or malformed file means nothing has been injected yet. */
export async function loadSessionInjections(sessionId: string, dir = sessionInjectionDir()): Promise<SessionInjectionState> {
  const empty: SessionInjectionState = { memoryIds: [], updatedAt: '' };
  const path = statePath(sessionId, dir);
  if (!path) return empty;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8')) as Partial<SessionInjectionState>;
    return {
      memoryIds: Array.isArray(parsed.memoryIds) ? parsed.memoryIds.filter((id): id is string => typeof id === 'string') : [],
      ...(typeof parsed.cardHash === 'string' ? { cardHash: parsed.cardHash } : {}),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return empty;
  }
}

export async function saveSessionInjections(
  sessionId: string,
  state: { memoryIds: string[]; cardHash?: string },
  dir = sessionInjectionDir(),
): Promise<void> {
  const path = statePath(sessionId, dir);
  if (!path) return;
  await mkdir(dir, { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  const value: SessionInjectionState = {
    memoryIds: [...new Set(state.memoryIds)],
    ...(state.cardHash ? { cardHash: state.cardHash } : {}),
    updatedAt: new Date().toISOString(),
  };
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`, 'utf-8');
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Forget what a session has been given, so the next turn sends everything again. */
export async function resetSessionInjections(sessionId: string, dir = sessionInjectionDir()): Promise<boolean> {
  const path = statePath(sessionId, dir);
  if (!path) return false;
  try {
    await stat(path);
  } catch {
    return false;
  }
  await rm(path, { force: true });
  return true;
}

/** Delete state for sessions that have not been touched for a while. */
export async function pruneSessionInjections(
  dir = sessionInjectionDir(),
  opts: { maxAgeMs?: number; nowMs?: number } = {},
): Promise<number> {
  const cutoff = (opts.nowMs ?? Date.now()) - (opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
  let removed = 0;
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      if ((await stat(path)).mtimeMs < cutoff) {
        await rm(path, { force: true });
        removed++;
      }
    } catch {
      // Gone already.
    }
  }
  return removed;
}
