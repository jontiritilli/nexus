import { mkdir, stat, writeFile } from 'fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'path';
import { removeEmbedding, upsertMemoryEmbeddings } from './embeddings.js';
import {
  currentLifecycleOps,
  logEvent,
  logLifecycleOp,
  readLifecycleOps,
} from './provenance.js';
import {
  listBeforeImages,
  readBeforeImage,
  readTombstoneByHash,
  removeBeforeImage,
  removeTombstone,
  writeTombstone,
} from './tombstones.js';
import {
  getMemory,
  getVaultPath,
  invalidateCache,
  loadConfig,
  parseMemoryFile,
  withMemoryLock,
  type Memory,
} from './vault.js';

/**
 * Recovery side of the delete journal (N7, D2 and D3): rollback, interrupted
 * delete recovery, and the retention purge. The write side lives in
 * `deleteMemory`.
 */

export const DEFAULT_REMOVED_RETENTION_DAYS = 30;

/** Retention for before-images. Config key: `lifecycle.removedRetentionDays`. */
export async function removedRetentionDays(): Promise<number> {
  const config = (await loadConfig()) as { lifecycle?: { removedRetentionDays?: unknown } };
  const value = config.lifecycle?.removedRetentionDays;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_REMOVED_RETENTION_DAYS;
}

function now(): string {
  return new Date().toISOString();
}

/**
 * Restore the before-image of a delete op. Returns the restored memory, or
 * null when the op was already rolled back. Throws when the op is unknown,
 * its before-image was purged, or the id or path is occupied again.
 */
export async function rollbackLifecycleOp(opId: string): Promise<Memory | null> {
  const vaultPath = await getVaultPath();
  const history = await readLifecycleOps(vaultPath, { opId });
  const del = history.find((record) => record.action === 'delete');
  if (!del) throw new Error(`Unknown lifecycle op: ${opId}`);
  if (history[history.length - 1].status === 'rolled_back') return null;
  const image = await readBeforeImage(vaultPath, opId);
  if (!image) throw new Error(`The before-image for ${opId} was purged or is missing; it cannot be rolled back.`);

  return withMemoryLock(vaultPath, image.memory_id, async () => {
    const target = resolve(vaultPath, image.rel_path);
    const rel = relative(vaultPath, target);
    if (isAbsolute(image.rel_path) || rel.startsWith('..') || isAbsolute(rel) || rel.split(/[\\/]/).some((part) => part.startsWith('_'))) {
      throw new Error(`Before-image ${opId} points outside the memory vault.`);
    }
    if (await getMemory(image.memory_id)) {
      throw new Error(`Memory ${image.memory_id} already exists; refusing to overwrite it.`);
    }
    if (await stat(target).then(() => true, () => false)) {
      throw new Error(`A file already exists at ${image.rel_path}; refusing to overwrite it.`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, image.raw, { encoding: 'utf-8', flag: 'wx' });
    invalidateCache();
    const memory = parseMemoryFile(target, image.raw);
    await upsertMemoryEmbeddings(vaultPath, memory).catch(() => {});

    // The claim is allowed again, so its tombstone must not block the restored file.
    const tombstone = await readTombstoneByHash(vaultPath, image.scope, image.claim_hash);
    if (tombstone?.op_id === opId) await removeTombstone(vaultPath, image.scope, image.claim_hash);
    await removeBeforeImage(vaultPath, opId);
    await logLifecycleOp(vaultPath, {
      ts: now(),
      op_id: opId,
      action: 'delete',
      status: 'rolled_back',
      memory_id: image.memory_id,
      scope: image.scope,
      claim_hash: image.claim_hash,
    });
    return memory;
  });
}

/**
 * Resolve deletes that crashed after the journal's `started` record. If the
 * memory file is still there the delete never took effect, so it is abandoned
 * and its tombstone and before-image are dropped. If the file is gone the
 * delete is completed.
 */
export async function recoverInterruptedDeletes(): Promise<{ abandoned: string[]; completed: string[] }> {
  const vaultPath = await getVaultPath();
  const abandoned: string[] = [];
  const completed: string[] = [];
  for (const record of (await currentLifecycleOps(vaultPath)).values()) {
    if (record.action !== 'delete' || record.status !== 'started' || !record.memory_id) continue;
    const memoryId = record.memory_id;
    await withMemoryLock(vaultPath, memoryId, async () => {
      const image = await readBeforeImage(vaultPath, record.op_id);
      if (await getMemory(memoryId)) {
        if (record.scope && record.claim_hash) {
          const tombstone = await readTombstoneByHash(vaultPath, record.scope, record.claim_hash);
          if (tombstone?.op_id === record.op_id) await removeTombstone(vaultPath, record.scope, record.claim_hash);
        }
        if (image) await removeBeforeImage(vaultPath, record.op_id);
        await logLifecycleOp(vaultPath, { ...record, ts: now(), status: 'abandoned' });
        abandoned.push(record.op_id);
      } else {
        await removeEmbedding(vaultPath, memoryId).catch(() => {});
        await logEvent(vaultPath, {
          ts: now(),
          memory_id: memoryId,
          event: 'deleted',
          ...(record.evidence_refs?.length ? { evidence_refs: record.evidence_refs } : {}),
        }).catch(() => {});
        await logLifecycleOp(vaultPath, { ...record, ts: now(), status: 'applied' });
        completed.push(record.op_id);
      }
    });
  }
  return { abandoned, completed };
}

/**
 * Delete before-images older than the retention window. The tombstone stays
 * with only its claim hash, scope, and timestamps: the free-text reason and
 * evidence refs are scrubbed so no removed content outlives the window.
 */
export async function purgeRemovedBeforeImages(
  opts: { retentionDays?: number; nowMs?: number } = {},
): Promise<{ purged: string[] }> {
  const vaultPath = await getVaultPath();
  const days = opts.retentionDays ?? await removedRetentionDays();
  const cutoff = (opts.nowMs ?? Date.now()) - days * 86_400_000;
  const ops = await currentLifecycleOps(vaultPath);
  const purged: string[] = [];
  for (const image of await listBeforeImages(vaultPath)) {
    // An in-flight delete still needs its image for recovery.
    if (ops.get(image.op_id)?.status === 'started') continue;
    const age = Date.parse(image.ts);
    if (!Number.isFinite(age) || age > cutoff) continue;
    const tombstone = await readTombstoneByHash(vaultPath, image.scope, image.claim_hash);
    if (tombstone?.op_id === image.op_id) {
      await writeTombstone(vaultPath, {
        claim_hash: tombstone.claim_hash,
        scope: tombstone.scope,
        reason: 'purged',
        evidence_refs: [],
        ts: tombstone.ts,
        op_id: tombstone.op_id,
        memory_id: '',
        purged_at: new Date(opts.nowMs ?? Date.now()).toISOString(),
      });
    }
    await removeBeforeImage(vaultPath, image.op_id);
    await logLifecycleOp(vaultPath, {
      ts: now(),
      op_id: `purge-${image.op_id}`,
      action: 'purge',
      status: 'purged',
      target_op_id: image.op_id,
      scope: image.scope,
      claim_hash: image.claim_hash,
    });
    purged.push(image.op_id);
  }
  return { purged };
}
