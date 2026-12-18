import { createHash } from 'crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { logLifecycleOp } from './provenance.js';

/**
 * Tombstones and before-images for deleted memories (N7, D2 and D3).
 *
 * Both live under `_provenance/`, outside the scanned vault. A tombstone holds
 * only the claim hash, so it can block resurrection after the text is gone.
 * A before-image holds the full file so a delete can be rolled back until the
 * retention window closes.
 */

export interface Tombstone {
  claim_hash: string;
  scope: string;
  /** Free text. Scrubbed when the before-image is purged. */
  reason: string;
  /** Scrubbed on purge. */
  evidence_refs: string[];
  ts: string;
  op_id: string;
  memory_id: string;
  purged_at?: string;
}

export interface BeforeImage {
  op_id: string;
  memory_id: string;
  ts: string;
  scope: string;
  claim_hash: string;
  /** Path of the memory file relative to the vault root. */
  rel_path: string;
  /** Exact file contents, frontmatter included. */
  raw: string;
}

export class TombstonedClaimError extends Error {
  readonly code = 'TOMBSTONED_CLAIM';
  constructor(readonly tombstone: Tombstone) {
    super(`This claim was deleted on ${tombstone.ts} (op ${tombstone.op_id}). Only a newer explicit user statement can restore it.`);
    this.name = 'TombstonedClaimError';
  }
}

/** Scope string matching the vault's own scope notion: `global` or `project/<id>`. */
export function tombstoneScope(tier: string, canonicalProjectId: string | undefined): string {
  return tier === 'global' ? 'global' : `project/${canonicalProjectId ?? ''}`;
}

/** Hash of the claim text after whitespace and case normalisation. */
export function claimHash(content: string): string {
  const normalized = content.trim().replace(/\s+/g, ' ').toLowerCase();
  return createHash('sha256').update(normalized).digest('hex');
}

export function newOpId(): string {
  return `del-${randomUUID()}`;
}

function tombstoneDir(vaultPath: string): string {
  return join(vaultPath, '_provenance', 'tombstones');
}

function removedDir(vaultPath: string): string {
  return join(vaultPath, '_provenance', 'removed');
}

function tombstoneFile(vaultPath: string, scope: string, hash: string): string {
  const key = createHash('sha256').update(`${scope}\0${hash}`).digest('hex');
  return join(tombstoneDir(vaultPath), `${key}.json`);
}

function beforeImageFile(vaultPath: string, opId: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(opId)) throw new Error(`Invalid op id: ${opId}`);
  return join(removedDir(vaultPath), `${opId}.json`);
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(value), { encoding: 'utf-8', mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as T;
  } catch {
    return null;
  }
}

export async function writeTombstone(vaultPath: string, tombstone: Tombstone): Promise<void> {
  await writeJsonAtomic(tombstoneFile(vaultPath, tombstone.scope, tombstone.claim_hash), tombstone);
}

export async function findTombstone(
  vaultPath: string,
  content: string,
  scope: string,
): Promise<Tombstone | null> {
  return readJson<Tombstone>(tombstoneFile(vaultPath, scope, claimHash(content)));
}

export async function readTombstoneByHash(
  vaultPath: string,
  scope: string,
  hash: string,
): Promise<Tombstone | null> {
  return readJson<Tombstone>(tombstoneFile(vaultPath, scope, hash));
}

export async function listTombstones(vaultPath: string): Promise<Tombstone[]> {
  let names: string[];
  try {
    names = await readdir(tombstoneDir(vaultPath));
  } catch {
    return [];
  }
  const out: Tombstone[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const t = await readJson<Tombstone>(join(tombstoneDir(vaultPath), name));
    if (t) out.push(t);
  }
  return out;
}

export async function removeTombstone(vaultPath: string, scope: string, hash: string): Promise<boolean> {
  try {
    await unlink(tombstoneFile(vaultPath, scope, hash));
    return true;
  } catch {
    return false;
  }
}

export async function writeBeforeImage(vaultPath: string, image: BeforeImage): Promise<void> {
  await writeJsonAtomic(beforeImageFile(vaultPath, image.op_id), image);
}

export async function readBeforeImage(vaultPath: string, opId: string): Promise<BeforeImage | null> {
  return readJson<BeforeImage>(beforeImageFile(vaultPath, opId));
}

export async function listBeforeImages(vaultPath: string): Promise<BeforeImage[]> {
  let names: string[];
  try {
    names = await readdir(removedDir(vaultPath));
  } catch {
    return [];
  }
  const out: BeforeImage[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const image = await readJson<BeforeImage>(join(removedDir(vaultPath), name));
    if (image) out.push(image);
  }
  return out;
}

export async function removeBeforeImage(vaultPath: string, opId: string): Promise<boolean> {
  try {
    await unlink(beforeImageFile(vaultPath, opId));
    return true;
  } catch {
    return false;
  }
}

/**
 * Guard a create or update. Throws when the claim is tombstoned, unless the
 * write counts as a newer explicit user statement, which clears the tombstone.
 *
 * An explicit statement is either a direct user write (anything that is not
 * extraction or a backfill) or an extracted `explicit`-level claim whose
 * `observedAt` is later than the tombstone. A replayed older transcript has an
 * older `observedAt` (or none), so it cannot restore the claim.
 */
export async function guardAgainstTombstone(
  vaultPath: string,
  write: {
    content: string;
    scope: string;
    source?: string;
    level?: string;
    observedAt?: string;
  },
): Promise<void> {
  const tombstone = await findTombstone(vaultPath, write.content, write.scope);
  if (!tombstone) return;
  const directUserWrite = write.source === undefined || write.source === 'manual';
  const observedMs = write.observedAt ? Date.parse(write.observedAt) : Number.NaN;
  const newerExplicit = write.level === 'explicit' &&
    Number.isFinite(observedMs) &&
    observedMs > Date.parse(tombstone.ts);
  if (!directUserWrite && !newerExplicit) throw new TombstonedClaimError(tombstone);
  await removeTombstone(vaultPath, tombstone.scope, tombstone.claim_hash);
  await logLifecycleOp(vaultPath, {
    ts: new Date().toISOString(),
    op_id: `clear-${randomUUID()}`,
    action: 'tombstone_cleared',
    status: 'applied',
    target_op_id: tombstone.op_id,
    memory_id: tombstone.memory_id,
    scope: tombstone.scope,
    claim_hash: tombstone.claim_hash,
  }).catch(() => {});
}
