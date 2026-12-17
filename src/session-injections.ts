import { createHash } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type DeliveredForm = 'full' | 'summary';

/** What was sent for one memory. Undefined fields mean unknown (a legacy file). */
export interface DeliveredEntry {
  revision?: string;
  form?: DeliveredForm;
}

export type DeliveryAction = 'send' | 'refresh' | 'upgrade-candidate' | 'skip';

/**
 * What one host session has already been given. Every injection stays in the
 * conversation, so sending the same memory or core card again each turn only
 * grows the context. This remembers what was sent so later turns send only
 * what is new or corrected.
 */
export interface SessionInjectionState {
  version: number;
  /** Memories already injected, with the revision and form that were sent. */
  delivered: Record<string, DeliveredEntry>;
  /** Ids of delivered memories, kept for older readers. */
  memoryIds: string[];
  /** Fingerprint of the core card already injected in full. */
  cardHash?: string;
  updatedAt: string;
}

const STATE_VERSION = 2;
const LOCK_STALE_MS = 10_000;
const LOCK_MAX_ATTEMPTS = 200;
const LOCK_BACKOFF_MS = 10;

/** Decide what to do with a memory given what this session already has. */
export function deliveryAction(entry: DeliveredEntry | undefined, revision: string): DeliveryAction {
  if (!entry) return 'send';
  if (entry.revision === undefined || entry.revision !== revision) return 'refresh';
  return entry.form === 'summary' ? 'upgrade-candidate' : 'skip';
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

function parseEntry(value: unknown): DeliveredEntry {
  if (typeof value !== 'object' || value === null) return {};
  const raw = value as { revision?: unknown; form?: unknown };
  return {
    ...(typeof raw.revision === 'string' ? { revision: raw.revision } : {}),
    ...(raw.form === 'full' || raw.form === 'summary' ? { form: raw.form } : {}),
  };
}

function isEmpty(entry: DeliveredEntry): boolean {
  return entry.revision === undefined && entry.form === undefined;
}

/**
 * Combine what is stored with what a turn just delivered for one memory.
 * A newer revision replaces the stored entry whatever its form, so a correction
 * that only fit as a summary is not delivered again. A known revision beats an
 * unknown (legacy) one. For the same revision, full beats summary and a
 * delivered full is never downgraded; an unknown form counts as full.
 */
export function mergeEntry(existing: DeliveredEntry | undefined, incoming: DeliveredEntry): DeliveredEntry {
  if (!existing || isEmpty(existing)) return incoming;
  if (isEmpty(incoming)) return existing;
  if (existing.revision !== incoming.revision) {
    if (incoming.revision === undefined) return existing;
    return incoming;
  }
  const rank = (entry: DeliveredEntry): number => (entry.form === 'summary' ? 0 : 1);
  return rank(existing) > rank(incoming) ? existing : incoming;
}

/** Merge a turn's delivered entries into a stored record, entry by entry. */
export function mergeDelivered(
  stored: Record<string, DeliveredEntry>,
  incoming: Record<string, DeliveredEntry>,
): Record<string, DeliveredEntry> {
  const merged: Record<string, DeliveredEntry> = { ...stored };
  for (const [id, entry] of Object.entries(incoming)) merged[id] = mergeEntry(merged[id], parseEntry(entry));
  return merged;
}

/** An unreadable, missing, or malformed file means nothing has been injected yet. */
export async function loadSessionInjections(sessionId: string, dir = sessionInjectionDir()): Promise<SessionInjectionState> {
  const empty: SessionInjectionState = { version: STATE_VERSION, delivered: {}, memoryIds: [], updatedAt: '' };
  const path = statePath(sessionId, dir);
  if (!path) return empty;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8')) as {
      delivered?: unknown;
      memoryIds?: unknown;
      cardHash?: unknown;
      updatedAt?: unknown;
    };
    const delivered: Record<string, DeliveredEntry> = {};
    if (typeof parsed.delivered === 'object' && parsed.delivered !== null && !Array.isArray(parsed.delivered)) {
      for (const [id, entry] of Object.entries(parsed.delivered)) delivered[id] = parseEntry(entry);
    }
    if (Array.isArray(parsed.memoryIds)) {
      for (const id of parsed.memoryIds) {
        if (typeof id === 'string' && !(id in delivered)) delivered[id] = {};
      }
    }
    return {
      version: STATE_VERSION,
      delivered,
      memoryIds: Object.keys(delivered),
      ...(typeof parsed.cardHash === 'string' ? { cardHash: parsed.cardHash } : {}),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return empty;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Remove a lock left by a crashed process. Breaking is itself serialized, and
 * the lock is checked again under that guard, so a contender that arrives late
 * cannot delete a lock another writer has just taken. Returns true if the lock
 * was removed.
 */
async function breakStaleLock(lockPath: string): Promise<boolean> {
  const guard = `${lockPath}.break`;
  try {
    await (await open(guard, 'wx')).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    try {
      if (Date.now() - (await stat(guard)).mtimeMs > LOCK_STALE_MS) await rm(guard, { force: true });
    } catch {
      // Gone already.
    }
    return false;
  }
  try {
    if (Date.now() - (await stat(lockPath)).mtimeMs <= LOCK_STALE_MS) return false;
    await rm(lockPath, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    await rm(guard, { force: true });
  }
}

async function withLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  let acquired = false;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS && !acquired; attempt++) {
    try {
      await (await open(lockPath, 'wx')).close();
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - (await stat(lockPath)).mtimeMs > LOCK_STALE_MS && (await breakStaleLock(lockPath))) continue;
      } catch {
        continue; // Released between the open and the stat.
      }
      await sleep(LOCK_BACKOFF_MS + Math.floor(Math.random() * LOCK_BACKOFF_MS));
    }
  }
  if (!acquired) throw new Error(`Could not lock session state: ${lockPath}`);
  try {
    return await fn();
  } finally {
    await rm(lockPath, { force: true });
  }
}

/** Merge into the current file under a per-session lock so concurrent hooks lose nothing. */
export async function saveSessionInjections(
  sessionId: string,
  state: { delivered: Record<string, DeliveredEntry>; cardHash?: string },
  dir = sessionInjectionDir(),
): Promise<void> {
  const path = statePath(sessionId, dir);
  if (!path) return;
  await mkdir(dir, { recursive: true });
  await withLock(`${path}.lock`, async () => {
    const current = await loadSessionInjections(sessionId, dir);
    const delivered = mergeDelivered(current.delivered, state.delivered);
    const cardHash = state.cardHash || current.cardHash;
    const value: SessionInjectionState = {
      version: STATE_VERSION,
      delivered,
      memoryIds: Object.keys(delivered),
      ...(cardHash ? { cardHash } : {}),
      updatedAt: new Date().toISOString(),
    };
    const temporary = `${path}.tmp-${process.pid}`;
    try {
      await writeFile(temporary, `${JSON.stringify(value)}\n`, 'utf-8');
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  });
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
    const isLock = name.endsWith('.json.lock') || name.endsWith('.json.lock.break');
    if (!isLock && !name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      const mtimeMs = (await stat(path)).mtimeMs;
      if (isLock) {
        if (Date.now() - mtimeMs > LOCK_STALE_MS) await rm(path, { force: true });
      } else if (mtimeMs < cutoff) {
        await rm(path, { force: true });
        removed++;
      }
    } catch {
      // Gone already.
    }
  }
  return removed;
}
