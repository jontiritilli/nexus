import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { currentLifecycleOps, logLifecycleOp, readEvents, readLifecycleOps } from './provenance.js';
import {
  TombstonedClaimError,
  claimHash,
  findTombstone,
  listBeforeImages,
  listTombstones,
  newOpId,
  readBeforeImage,
  writeBeforeImage,
  writeTombstone,
} from './tombstones.js';
import {
  getMemory,
  deleteMemory,
  saveMemory,
  updateMemory,
} from './vault.js';
import {
  purgeRemovedBeforeImages,
  recoverInterruptedDeletes,
  rollbackLifecycleOp,
} from './removal.js';

let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nexus-tombstone-test-'));
  previous = process.env.NEXUS_VAULT_PATH;
  process.env.NEXUS_VAULT_PATH = root;
});

afterEach(async () => {
  if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
  else process.env.NEXUS_VAULT_PATH = previous;
  await rm(root, { recursive: true, force: true });
});

const CLAIM = 'The user works at Acme Corp.';

async function saveClaim(id = 'claim-1', content = CLAIM) {
  return saveMemory({ id, type: 'context', content });
}

async function fileExists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

describe('deleteMemory with tombstones', () => {
  it('keeps the old single-argument form working', async () => {
    await saveClaim();
    expect(await deleteMemory('claim-1')).toBe(true);
    expect(await getMemory('claim-1')).toBeNull();
    expect(await deleteMemory('claim-1')).toBe(false);
  });

  it('writes a tombstone, a before-image, and a journal trail', async () => {
    const saved = await saveClaim();
    expect(await deleteMemory('claim-1', { reason: 'user retracted', evidence: ['session:abc'] })).toBe(true);
    expect(await fileExists(saved.filePath)).toBe(false);

    const tombstone = await findTombstone(root, CLAIM, 'global');
    expect(tombstone).toMatchObject({
      claim_hash: claimHash(CLAIM),
      scope: 'global',
      reason: 'user retracted',
      evidence_refs: ['session:abc'],
      memory_id: 'claim-1',
    });
    expect(Date.parse(tombstone!.ts)).not.toBeNaN();

    const image = await readBeforeImage(root, tombstone!.op_id);
    expect(image?.raw).toContain(CLAIM);
    expect(image?.raw).toContain('id: claim-1');
    // Stored outside the scanned vault directories.
    expect(await readdir(join(root, '_provenance', 'removed'))).toHaveLength(1);

    const journal = await readLifecycleOps(root, { opId: tombstone!.op_id });
    expect(journal.map((r) => r.status)).toEqual(['started', 'applied']);
    const events = await readEvents(root, { memoryId: 'claim-1' });
    expect(events.some((e) => e.event === 'deleted' && e.evidence_refs?.[0] === 'session:abc')).toBe(true);
  });

  it('defaults the reason when the caller gives none', async () => {
    await saveClaim();
    await deleteMemory('claim-1');
    expect((await findTombstone(root, CLAIM, 'global'))?.reason).toBe('unspecified');
  });
});

describe('tombstone matching', () => {
  beforeEach(async () => {
    await saveClaim();
    await deleteMemory('claim-1', { reason: 'wrong' });
  });

  it('blocks an extracted create of the same claim, ignoring case and spacing', async () => {
    await expect(saveMemory({
      id: 'other', type: 'context', source: 'extract', content: '  the user works   AT acme corp. ',
    })).rejects.toBeInstanceOf(TombstonedClaimError);
    expect(await getMemory('other')).toBeNull();
  });

  it('blocks an extracted update that would restore the claim', async () => {
    await saveMemory({ id: 'victim', type: 'context', content: 'The user works somewhere else.' });
    await expect(updateMemory('victim', { content: CLAIM }, { source: 'extract' }))
      .rejects.toBeInstanceOf(TombstonedClaimError);
    expect((await getMemory('victim'))?.content).toBe('The user works somewhere else.');
  });

  it('does not block a different claim or a different scope', async () => {
    await saveMemory({ id: 'diff', type: 'context', source: 'extract', content: 'The user works at Initech.' });
    const projectScoped = await saveMemory({
      id: 'proj', type: 'context', tier: 'project', project: 'demo', source: 'extract', content: CLAIM,
    });
    expect(projectScoped.id).toBe('proj');
  });
});

describe('clearing a tombstone', () => {
  beforeEach(async () => {
    await saveClaim();
    await deleteMemory('claim-1');
  });

  it('is cleared by a direct user write', async () => {
    const restated = await saveMemory({ id: 'claim-2', type: 'context', source: 'manual', content: CLAIM });
    expect(restated.content).toBe(CLAIM);
    expect(await findTombstone(root, CLAIM, 'global')).toBeNull();
    const cleared = (await readLifecycleOps(root)).filter((r) => r.action === 'tombstone_cleared');
    expect(cleared).toHaveLength(1);
  });

  it('is cleared by an extracted explicit claim observed after the delete', async () => {
    const tomb = (await findTombstone(root, CLAIM, 'global'))!;
    const later = new Date(Date.parse(tomb.ts) + 60_000).toISOString();
    await saveMemory({
      id: 'claim-3', type: 'context', source: 'extract', level: 'explicit', observed_at: later, content: CLAIM,
    });
    expect(await findTombstone(root, CLAIM, 'global')).toBeNull();
  });

  it('is not cleared by an older transcript, even at explicit level', async () => {
    const tomb = (await findTombstone(root, CLAIM, 'global'))!;
    const earlier = new Date(Date.parse(tomb.ts) - 60_000).toISOString();
    await expect(saveMemory({
      id: 'claim-4', type: 'context', source: 'extract', level: 'explicit', observed_at: earlier, content: CLAIM,
    })).rejects.toBeInstanceOf(TombstonedClaimError);
    expect(await findTombstone(root, CLAIM, 'global')).not.toBeNull();
  });
});

describe('rollbackLifecycleOp', () => {
  it('restores the exact file, drops the tombstone, and is idempotent', async () => {
    const saved = await saveClaim();
    const original = await readFile(saved.filePath, 'utf-8');
    await deleteMemory('claim-1', { reason: 'mistake' });
    const opId = (await findTombstone(root, CLAIM, 'global'))!.op_id;

    const restored = await rollbackLifecycleOp(opId);
    expect(restored?.id).toBe('claim-1');
    expect(await readFile(saved.filePath, 'utf-8')).toBe(original);
    expect((await getMemory('claim-1'))?.content).toBe(CLAIM);
    expect(await findTombstone(root, CLAIM, 'global')).toBeNull();
    expect((await currentLifecycleOps(root)).get(opId)?.status).toBe('rolled_back');

    expect(await rollbackLifecycleOp(opId)).toBeNull();
  });

  it('rejects unknown ops and refuses to overwrite a live memory', async () => {
    await expect(rollbackLifecycleOp('del-missing')).rejects.toThrow(/Unknown lifecycle op/);
    await saveClaim();
    await deleteMemory('claim-1');
    const opId = (await findTombstone(root, CLAIM, 'global'))!.op_id;
    await saveMemory({ id: 'claim-1', type: 'context', source: 'manual', content: 'Replacement.' });
    await expect(rollbackLifecycleOp(opId)).rejects.toThrow(/already exists/);
  });
});

describe('retention purge', () => {
  it('removes the before-image after the window and leaves only the hash', async () => {
    await saveClaim();
    await deleteMemory('claim-1', { reason: 'contains private detail', evidence: ['session:abc'] });
    const tomb = (await findTombstone(root, CLAIM, 'global'))!;
    const day = 86_400_000;

    expect((await purgeRemovedBeforeImages({ retentionDays: 30, nowMs: Date.parse(tomb.ts) + 29 * day })).purged).toEqual([]);
    expect(await listBeforeImages(root)).toHaveLength(1);

    const result = await purgeRemovedBeforeImages({ retentionDays: 30, nowMs: Date.parse(tomb.ts) + 31 * day });
    expect(result.purged).toEqual([tomb.op_id]);
    expect(await listBeforeImages(root)).toHaveLength(0);

    const [left] = await listTombstones(root);
    expect(left.claim_hash).toBe(claimHash(CLAIM));
    expect(left.reason).toBe('purged');
    expect(left.evidence_refs).toEqual([]);
    expect(left.memory_id).toBe('');
    expect(JSON.stringify(left)).not.toContain('private detail');

    // The hash still blocks resurrection, but rollback is gone.
    await expect(saveMemory({ id: 'again', type: 'context', source: 'extract', content: CLAIM }))
      .rejects.toBeInstanceOf(TombstonedClaimError);
    await expect(rollbackLifecycleOp(tomb.op_id)).rejects.toThrow(/purged or is missing/);
  });

  it('defaults to a 30 day window', async () => {
    await saveClaim();
    await deleteMemory('claim-1');
    const tomb = (await findTombstone(root, CLAIM, 'global'))!;
    const day = 86_400_000;
    expect((await purgeRemovedBeforeImages({ nowMs: Date.parse(tomb.ts) + 29 * day })).purged).toEqual([]);
    expect((await purgeRemovedBeforeImages({ nowMs: Date.parse(tomb.ts) + 31 * day })).purged).toEqual([tomb.op_id]);
  });
});

describe('interrupted delete', () => {
  async function simulateCrashAfterJournal(): Promise<string> {
    const saved = await saveClaim();
    const opId = newOpId();
    const ts = new Date().toISOString();
    const scope = 'global';
    const hash = claimHash(CLAIM);
    await writeBeforeImage(root, {
      op_id: opId, memory_id: 'claim-1', ts, scope, claim_hash: hash,
      rel_path: saved.filePath.slice(root.length + 1), raw: await readFile(saved.filePath, 'utf-8'),
    });
    await writeTombstone(root, {
      claim_hash: hash, scope, reason: 'x', evidence_refs: [], ts, op_id: opId, memory_id: 'claim-1',
    });
    await logLifecycleOp(root, {
      ts, op_id: opId, action: 'delete', status: 'started', memory_id: 'claim-1', scope, claim_hash: hash,
    });
    return opId;
  }

  it('abandons the op when the file survived, leaving the memory fully usable', async () => {
    const opId = await simulateCrashAfterJournal();
    const result = await recoverInterruptedDeletes();
    expect(result).toEqual({ abandoned: [opId], completed: [] });
    expect(await getMemory('claim-1')).not.toBeNull();
    expect(await findTombstone(root, CLAIM, 'global')).toBeNull();
    expect(await readBeforeImage(root, opId)).toBeNull();
    expect((await currentLifecycleOps(root)).get(opId)?.status).toBe('abandoned');
  });

  it('completes the op when the file is already gone', async () => {
    const opId = await simulateCrashAfterJournal();
    const { unlink } = await import('fs/promises');
    await unlink((await getMemory('claim-1'))!.filePath);

    const result = await recoverInterruptedDeletes();
    expect(result).toEqual({ abandoned: [], completed: [opId] });
    expect(await findTombstone(root, CLAIM, 'global')).not.toBeNull();
    expect((await currentLifecycleOps(root)).get(opId)?.status).toBe('applied');
    expect((await readEvents(root, { memoryId: 'claim-1' })).some((e) => e.event === 'deleted')).toBe(true);
    // Recovery is a no-op the second time.
    expect(await recoverInterruptedDeletes()).toEqual({ abandoned: [], completed: [] });
  });

  it('does not purge the before-image of an in-flight delete', async () => {
    const opId = await simulateCrashAfterJournal();
    const far = Date.now() + 365 * 86_400_000;
    expect((await purgeRemovedBeforeImages({ retentionDays: 30, nowMs: far })).purged).toEqual([]);
    expect(await readBeforeImage(root, opId)).not.toBeNull();
  });
});

describe('replay after deletion', () => {
  it('does not duplicate ops when the delete is replayed', async () => {
    await saveClaim();
    expect(await deleteMemory('claim-1', { reason: 'wrong' })).toBe(true);
    expect(await deleteMemory('claim-1', { reason: 'wrong' })).toBe(false);
    expect([...(await currentLifecycleOps(root)).values()].filter((r) => r.action === 'delete')).toHaveLength(1);
    expect(await listTombstones(root)).toHaveLength(1);
  });

  it('does not let a replayed extraction restore the claim under the same id', async () => {
    await saveClaim();
    await deleteMemory('claim-1', { reason: 'wrong' });
    await expect(saveMemory({ id: 'claim-1', type: 'context', source: 'extract', content: CLAIM }))
      .rejects.toBeInstanceOf(TombstonedClaimError);
    expect(await getMemory('claim-1')).toBeNull();
  });

  it('treats legacy bare deleted events as creating no tombstone', async () => {
    await mkdir(join(root, '_provenance'), { recursive: true });
    await appendFile(
      join(root, '_provenance', 'events.jsonl'),
      JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', memory_id: 'legacy', event: 'deleted' }) + '\n',
    );
    const saved = await saveMemory({ id: 'legacy-2', type: 'context', source: 'extract', content: CLAIM });
    expect(saved.id).toBe('legacy-2');
    expect(await listTombstones(root)).toEqual([]);
  });
});
