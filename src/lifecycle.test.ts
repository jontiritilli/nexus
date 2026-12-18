import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  applyLifecycleOp,
  recordRestatement,
  rollbackLifecycleOp,
  type LifecycleContext,
} from './lifecycle.js';
import { corroborationCounts } from './corroboration.js';
import { readEvents, readLifecycleOps } from './provenance.js';
import { memoryRevision } from './revision.js';
import { findTombstone, readBeforeImage } from './tombstones.js';
import { getMemory, saveMemory, updateMemory } from './vault.js';

let root: string;
let previous: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nexus-lifecycle-test-'));
  previous = process.env.NEXUS_VAULT_PATH;
  process.env.NEXUS_VAULT_PATH = root;
});

afterEach(async () => {
  if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
  else process.env.NEXUS_VAULT_PATH = previous;
  await rm(root, { recursive: true, force: true });
});

const USER: LifecycleContext = { actor: 'user', observer: 'claude-code:mcp' };
const EXTRACT: LifecycleContext = { actor: 'extract', observer: 'claude-code:extract', source: 'extract', sessionId: 'sess-1' };
const REFLECT: LifecycleContext = { actor: 'reflect', observer: 'nexus:reflect' };

async function user(id: string, content: string, extra: Partial<Parameters<typeof saveMemory>[0]> = {}) {
  return saveMemory({ id, type: 'context', content, observer: 'claude-code:cli', ...extra });
}

async function extracted(id: string, content: string, extra: Partial<Parameters<typeof saveMemory>[0]> = {}) {
  return saveMemory({ id, type: 'context', content, observer: 'claude-code:extract', source: 'extract', ...extra });
}

async function journal(opId: string) {
  return readLifecycleOps(root, { opId });
}

describe('create', () => {
  it('saves through the vault and journals the op with the new revision', async () => {
    const result = await applyLifecycleOp({
      type: 'create',
      memory: { id: 'c1', type: 'context', content: 'The user likes tea.', evidence_refs: ['t-1'] },
    }, USER);

    expect(result).toMatchObject({ status: 'applied', outcome: 'created' });
    if (result.status !== 'applied') throw new Error('unreachable');
    const created = await getMemory('c1');
    expect(created?.content).toBe('The user likes tea.');
    const [record] = await journal(result.opId);
    expect(record).toMatchObject({
      action: 'create',
      status: 'applied',
      actor: 'user',
      memory_id: 'c1',
      evidence_refs: ['t-1'],
      after_revisions: { c1: memoryRevision(created!) },
    });
  });

  it('drops an extracted create of a deleted claim, but a direct user write clears the tombstone', async () => {
    await user('gone', 'The user keeps an axolotl.');
    await applyLifecycleOp({ type: 'retract', id: 'gone', reason: 'user said so', evidenceRefs: [] }, USER);
    expect(await findTombstone(root, 'The user keeps an axolotl.', 'global')).not.toBeNull();

    const replay = await applyLifecycleOp({
      type: 'create',
      memory: { id: 'again', type: 'context', content: 'The user keeps an axolotl.', source: 'extract', observed_at: '2000-01-01T00:00:00.000Z' },
    }, EXTRACT);
    expect(replay).toMatchObject({ status: 'dropped', reason: 'tombstoned' });
    expect(await getMemory('again')).toBeNull();

    const restated = await applyLifecycleOp({
      type: 'create',
      memory: { id: 'again', type: 'context', content: 'The user keeps an axolotl.' },
    }, USER);
    expect(restated).toMatchObject({ status: 'applied', outcome: 'created' });
    expect(await findTombstone(root, 'The user keeps an axolotl.', 'global')).toBeNull();
  });

  it('returns duplicate when the same keyed create is retried', async () => {
    const op = { type: 'create' as const, memory: { id: 'k1', type: 'context' as const, content: 'A keyed fact.' } };
    const first = await applyLifecycleOp(op, { ...EXTRACT, key: 'transcript\u00000\u00001' });
    expect(first.status).toBe('applied');
    const second = await applyLifecycleOp(op, { ...EXTRACT, key: 'transcript\u00000\u00001' });
    expect(second).toMatchObject({ status: 'duplicate', opId: (first as { opId: string }).opId });
    expect((await readEvents(root, { memoryId: 'k1' })).filter((event) => event.event === 'created')).toHaveLength(1);
  });
});

describe('update', () => {
  it('drops a proposal made against an older revision', async () => {
    const before = await user('u1', 'Employer: Quillfeather.');
    const proposedAt = memoryRevision(before);
    await updateMemory('u1', { content: 'Employer: Marrowdale.' });

    const result = await applyLifecycleOp({
      type: 'update',
      id: 'u1',
      patch: { content: 'Employer: Fernwick.' },
      expectRevision: proposedAt,
    }, EXTRACT);

    expect(result).toMatchObject({ status: 'dropped', reason: 'stale' });
    expect((await getMemory('u1'))?.content).toBe('Employer: Marrowdale.');
    const [record] = await journal(result.opId);
    expect(record).toMatchObject({ status: 'dropped', reason: 'stale' });
  });

  it('drops an update to an unknown id', async () => {
    expect(await applyLifecycleOp({ type: 'update', id: 'nope', patch: { tags: ['x'] } }, USER))
      .toMatchObject({ status: 'dropped', reason: 'unknown-id' });
  });

  it('keeps a contested record contested on model-only evidence and resolves it on the user own statement', async () => {
    await user('c1', 'The favorite editor is Helix.');
    await applyLifecycleOp({ type: 'contest', id: 'c1', reason: 'reported wrong' }, USER);
    expect(await getMemory('c1')).toMatchObject({ status: 'contested', contested_reason: 'reported wrong' });

    const modelOnly = await applyLifecycleOp(
      { type: 'update', id: 'c1', patch: { confidence: 0.9 }, evidenceRefs: ['a-1'], userStated: false },
      EXTRACT,
    );
    expect(modelOnly).toMatchObject({ status: 'applied', outcome: 'updated' });
    expect((await getMemory('c1'))?.status).toBe('contested');

    const confirmed = await applyLifecycleOp(
      { type: 'update', id: 'c1', patch: { confidence: 0.95 }, evidenceRefs: ['u-1'], userStated: true },
      EXTRACT,
    );
    expect(confirmed).toMatchObject({ status: 'applied', outcome: 'resolved' });
    const after = await getMemory('c1');
    expect(after?.status).toBe('active');
    expect(after?.contested_reason).toBeUndefined();
    const [record] = await journal(confirmed.opId);
    expect(record.action).toBe('resolve');
  });

  it('is idempotent for a keyed op while its effect is still in place', async () => {
    await user('i1', 'Old text.');
    const ctx = { ...EXTRACT, key: 'k\u00000\u00000' };
    const first = await applyLifecycleOp({ type: 'update', id: 'i1', patch: { content: 'New text.' } }, ctx);
    const second = await applyLifecycleOp({ type: 'update', id: 'i1', patch: { content: 'New text.' } }, ctx);
    expect(first.status).toBe('applied');
    expect(second.status).toBe('duplicate');
    expect((await readEvents(root, { memoryId: 'i1' })).filter((event) => event.event === 'edited')).toHaveLength(1);
  });
});

describe('contest', () => {
  it('records the reason and is a no-op on an already contested record', async () => {
    await user('x1', 'A claim.');
    const first = await applyLifecycleOp({ type: 'contest', id: 'x1', reason: 'two sources disagree' }, REFLECT);
    expect(first).toMatchObject({ status: 'applied', outcome: 'contested' });
    expect((await getMemory('x1'))?.contested_reason).toBe('two sources disagree');
    const again = await applyLifecycleOp({ type: 'contest', id: 'x1', reason: 'other' }, REFLECT);
    expect(again).toMatchObject({ status: 'applied', outcome: 'unchanged' });
    expect((await getMemory('x1'))?.contested_reason).toBe('two sources disagree');
  });

  it('refuses a contest with no reason', async () => {
    await user('x2', 'A claim.');
    expect(await applyLifecycleOp({ type: 'contest', id: 'x2', reason: '  ' }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'invalid' });
  });
});

describe('flag (D16)', () => {
  const tie = { valid_from: '2025-01-01T00:00:00.000Z', observed_at: '2025-01-01T00:00:00.000Z' };

  it('journals the pair and leaves both records active and unchanged', async () => {
    const a = await user('f1', 'The pet is a tortoise.', tie);
    const b = await user('f2', 'The pet is a parrot.', tie);
    const result = await applyLifecycleOp({
      type: 'flag', ids: ['f2', 'f1'], reason: 'same trust rank and date', detail: 'different pets',
      expectRevisions: { f1: memoryRevision(a), f2: memoryRevision(b) },
    }, REFLECT);

    expect(result).toMatchObject({ status: 'applied', outcome: 'flagged' });
    if (result.status !== 'applied') throw new Error('unreachable');
    expect(await getMemory('f1')).toMatchObject({ status: 'active' });
    expect(await getMemory('f2')).toMatchObject({ status: 'active' });
    expect(memoryRevision((await getMemory('f1'))!)).toBe(memoryRevision(a));
    const records = await journal(result.opId);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      action: 'flag', status: 'applied', actor: 'reflect', memory_ids: ['f1', 'f2'],
      reason: 'same trust rank and date (different pets)',
    });
  });

  it('is idempotent: the same pair and reason never writes a second entry, in either order', async () => {
    await user('f3', 'The pet is a tortoise.', tie);
    await user('f4', 'The pet is a parrot.', tie);
    const first = await applyLifecycleOp({ type: 'flag', ids: ['f3', 'f4'], reason: 'tie' }, REFLECT);
    const again = await applyLifecycleOp({ type: 'flag', ids: ['f4', 'f3'], reason: 'tie', detail: 'worded differently by the model' }, REFLECT);
    expect(first).toMatchObject({ status: 'applied' });
    expect(again).toMatchObject({ status: 'duplicate' });
    if (first.status === 'dropped') throw new Error('unreachable');
    expect(again.opId).toBe(first.opId);
    const flags = (await readLifecycleOps(root)).filter((record) => record.action === 'flag');
    expect(flags).toHaveLength(1);
  });

  it('a different reason is a different flag', async () => {
    await user('f5', 'One.', tie);
    await user('f6', 'Two.', tie);
    await applyLifecycleOp({ type: 'flag', ids: ['f5', 'f6'], reason: 'tie' }, REFLECT);
    const other = await applyLifecycleOp({ type: 'flag', ids: ['f5', 'f6'], reason: 'other reason' }, REFLECT);
    expect(other).toMatchObject({ status: 'applied' });
  });

  it('drops a stale flag, an unknown id, an inactive record, and a missing reason', async () => {
    const a = await user('f7', 'One.', tie);
    await user('f8', 'Two.', tie);
    await updateMemory('f7', { content: 'One, edited.' });
    expect(await applyLifecycleOp({ type: 'flag', ids: ['f7', 'f8'], reason: 'tie', expectRevisions: { f7: memoryRevision(a) } }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'stale' });
    expect(await applyLifecycleOp({ type: 'flag', ids: ['f7', 'nope'], reason: 'tie' }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'unknown-id' });
    expect(await applyLifecycleOp({ type: 'flag', ids: ['f7', 'f8'], reason: ' ' }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'invalid' });
    await applyLifecycleOp({ type: 'contest', id: 'f8', reason: 'doubted' }, REFLECT);
    expect(await applyLifecycleOp({ type: 'flag', ids: ['f7', 'f8'], reason: 'tie' }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'invalid' });
  });
});

describe('retract (D1)', () => {
  it('deletes on an explicit user retraction: tombstone, before-image, journal, no index entry', async () => {
    const saved = await user('r1', 'The user plays the bassoon.');
    const result = await applyLifecycleOp({
      type: 'retract', id: 'r1', reason: 'never did', evidenceRefs: ['u-1'], userStated: true,
    }, EXTRACT);

    expect(result).toMatchObject({ status: 'applied', outcome: 'deleted' });
    if (result.status !== 'applied') throw new Error('unreachable');
    expect(await getMemory('r1')).toBeNull();
    expect(await findTombstone(root, saved.content, 'global')).toMatchObject({ reason: 'never did', evidence_refs: ['u-1'] });
    const deleteOp = result.deleteOpIds![0];
    expect(await readBeforeImage(root, deleteOp)).toMatchObject({ memory_id: 'r1' });
    const [record] = await journal(result.opId);
    expect(record).toMatchObject({ action: 'retract', status: 'applied', target_op_id: deleteOp, after_revisions: { r1: 'deleted' } });
    expect((await readEvents(root, { memoryId: 'r1' })).find((event) => event.event === 'deleted')?.op_id).toBe(deleteOp);
  });

  it('only contests when the model alone doubts a record', async () => {
    await user('r2', 'The user lives in Reykjavik.');
    const result = await applyLifecycleOp({
      type: 'retract', id: 'r2', reason: 'may be out of date', evidenceRefs: ['a-1'], userStated: false,
    }, EXTRACT);

    expect(result).toMatchObject({ status: 'applied', outcome: 'contested' });
    expect(await getMemory('r2')).toMatchObject({ status: 'contested' });
  });

  it('deletes an extracted record that a higher-trust record contradicts, and not the reverse', async () => {
    await extracted('wrong', 'The user drives a red Ferrari.');
    await user('right', 'The user drives a blue Civic.');

    const reverse = await applyLifecycleOp({
      type: 'retract', id: 'right', reason: 'conflicts', evidenceRefs: ['a-1'], contradictedBy: 'wrong',
    }, EXTRACT);
    expect(reverse).toMatchObject({ status: 'applied', outcome: 'contested' });
    expect((await getMemory('right'))?.status).toBe('contested');

    const result = await applyLifecycleOp({
      type: 'retract', id: 'wrong', reason: 'contradicted by the user record', evidenceRefs: ['a-1'], contradictedBy: 'right',
    }, EXTRACT);
    // The user record is now contested, so it cannot disprove anything.
    expect(result).toMatchObject({ status: 'applied', outcome: 'contested' });
    expect(await getMemory('wrong')).not.toBeNull();
  });

  it('deletes with a higher-trust active contradicting record', async () => {
    await extracted('wrong', 'The user drives a red Ferrari.');
    await user('right', 'The user drives a blue Civic.');
    const result = await applyLifecycleOp({
      type: 'retract', id: 'wrong', reason: 'contradicted by the user record', evidenceRefs: ['a-1'], contradictedBy: 'right',
    }, EXTRACT);
    expect(result).toMatchObject({ status: 'applied', outcome: 'deleted' });
    expect(await getMemory('wrong')).toBeNull();
    expect((await getMemory('right'))?.status).toBe('active');
  });

  it('rewrites only the claim in place with replacement text and keeps the ID', async () => {
    const original = 'Employer is Marrowdale. Office is in Lisbon. Rotation is monthly.';
    await user('r3', original, { title: 'Work profile', tags: ['work'] });
    const result = await applyLifecycleOp({
      type: 'retract', id: 'r3', reason: 'user disputed one claim', evidenceRefs: ['u-1'], userStated: true,
      claim: 'Office is in Lisbon.', content: 'Employer is Marrowdale. Rotation is monthly.',
    }, EXTRACT);

    expect(result).toMatchObject({ status: 'applied', outcome: 'rewritten' });
    const after = await getMemory('r3');
    expect(after).toMatchObject({ id: 'r3', title: 'Work profile', status: 'active', tags: ['work'] });
    expect(after?.content).toBe('Employer is Marrowdale. Rotation is monthly.');
    expect(after?.evidence_refs).toContain('u-1');
  });

  it('refuses a model retraction with no evidence and a stale one', async () => {
    const before = await user('r4', 'A fact.');
    expect(await applyLifecycleOp({ type: 'retract', id: 'r4', reason: 'hunch', evidenceRefs: [] }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'no-evidence' });
    await updateMemory('r4', { content: 'A changed fact.' });
    expect(await applyLifecycleOp({
      type: 'retract', id: 'r4', reason: 'user', evidenceRefs: ['u-1'], userStated: true,
      expectRevision: memoryRevision(before),
    }, EXTRACT)).toMatchObject({ status: 'dropped', reason: 'stale' });
    expect(await getMemory('r4')).not.toBeNull();
  });

  it('lets a rollback restore the retracted record', async () => {
    await user('r5', 'The user plays the oboe.');
    const result = await applyLifecycleOp({ type: 'retract', id: 'r5', reason: 'oops', evidenceRefs: [] }, USER);
    if (result.status !== 'applied') throw new Error('unreachable');
    await rollbackLifecycleOp(result.deleteOpIds![0]);
    expect((await getMemory('r5'))?.content).toBe('The user plays the oboe.');
    expect(await findTombstone(root, 'The user plays the oboe.', 'global')).toBeNull();
  });
});

describe('supersede (D4)', () => {
  const replacement = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
    id, type: 'context' as const, content, source: 'extract' as const, observer: 'claude-code:extract', ...extra,
  });

  it('does not let an inferred replacement supersede an explicit user record', async () => {
    await user('e1', 'The employer is Marrowdale.');
    const result = await applyLifecycleOp({
      type: 'supersede', predecessorId: 'e1', evidenceRefs: ['a-1'],
      replacement: replacement('e2', 'The employer is Fernwick.', { level: 'deductive', derived_from: ['e1'] }),
    }, EXTRACT);

    expect(result).toMatchObject({ status: 'dropped', reason: 'precedence' });
    expect((await getMemory('e1'))?.status).toBe('active');
    expect(await getMemory('e2')).toBeNull();
  });

  it('lets a newer extracted statement of the user own words supersede a user record', async () => {
    await user('t1', 'Job title: Senior Engineer.', { valid_from: '2023-01-01T00:00:00.000Z' });
    const result = await applyLifecycleOp({
      type: 'supersede', predecessorId: 't1', evidenceRefs: ['u-1'],
      replacement: replacement('t2', 'Job title: Staff Engineer.', { valid_from: '2025-06-01T00:00:00.000Z' }),
    }, EXTRACT);

    expect(result).toMatchObject({ status: 'applied', outcome: 'superseded' });
    expect((await getMemory('t1'))?.status).toBe('superseded');
    expect(await getMemory('t2')).toMatchObject({ status: 'active', supersedes: ['t1'] });
    const events = await readEvents(root, { memoryId: 't1' });
    expect(events.find((event) => event.event === 'superseded')?.op_id).toBe(result.opId);
  });

  it('drops an older extracted statement against a newer user record', async () => {
    await user('t3', 'Job title: Staff Engineer.', { valid_from: '2025-06-01T00:00:00.000Z' });
    const result = await applyLifecycleOp({
      type: 'supersede', predecessorId: 't3', evidenceRefs: ['u-1'],
      replacement: replacement('t4', 'Job title: Senior Engineer.', { valid_from: '2023-01-01T00:00:00.000Z' }),
    }, EXTRACT);
    expect(result).toMatchObject({ status: 'dropped', reason: 'precedence' });
  });

  it('contests both records on a true tie', async () => {
    await user('q1', 'The pet is a tortoise.', { valid_from: '2025-01-01T00:00:00.000Z', observed_at: '2025-01-01T00:00:00.000Z' });
    const result = await applyLifecycleOp({
      type: 'supersede', predecessorId: 'q1', evidenceRefs: ['u-1'],
      replacement: replacement('q2', 'The pet is a parrot.', {
        valid_from: '2025-01-01T00:00:00.000Z', observed_at: '2025-01-01T00:00:00.000Z',
      }),
    }, EXTRACT);

    expect(result).toMatchObject({ status: 'applied', outcome: 'contested' });
    expect(await getMemory('q1')).toMatchObject({ status: 'contested' });
    const successor = await getMemory('q2');
    expect(successor).toMatchObject({ status: 'contested' });
    expect(successor?.contested_reason).toContain('same trust rank');
  });

  it('resolves a contested predecessor when a newer record wins', async () => {
    await extracted('k1', 'The editor is Vim.', { level: 'deductive', observed_at: '2026-01-01T00:00:00.000Z' });
    await applyLifecycleOp({ type: 'contest', id: 'k1', reason: 'doubt' }, REFLECT);
    const result = await applyLifecycleOp({
      type: 'supersede', predecessorId: 'k1', evidenceRefs: ['u-1'],
      replacement: replacement('k2', 'The editor is Helix.', { observed_at: '2026-02-01T00:00:00.000Z' }),
    }, EXTRACT);
    expect(result).toMatchObject({ status: 'applied', outcome: 'superseded' });
    expect((await getMemory('k1'))?.status).toBe('superseded');
  });

  it('never crosses scope and trusts an explicit user link without a precedence check', async () => {
    await user('s1', 'Global fact.');
    await user('s2', 'Project fact.', { tier: 'project', project: 'orbit' });
    expect(await applyLifecycleOp({ type: 'supersede', predecessorId: 's1', successorId: 's2' }, USER))
      .toMatchObject({ status: 'dropped', reason: 'scope-mismatch' });

    await extracted('s3', 'Inferred fact.', { level: 'deductive', derived_from: ['s1'] });
    const linked = await applyLifecycleOp({ type: 'supersede', predecessorId: 's1', successorId: 's3' }, USER);
    expect(linked).toMatchObject({ status: 'applied', outcome: 'superseded' });
  });
});

describe('merge (D8)', () => {
  async function pair(extraA: Partial<Parameters<typeof saveMemory>[0]> = {}, extraB: Partial<Parameters<typeof saveMemory>[0]> = {}) {
    await user('m1', 'Editor preference: Helix is the main editor.', {
      type: 'preference', title: 'Editor', tags: ['editor'], evidence_refs: ['ev-1'], ...extraA,
    });
    await user('m2', 'Editor preference: font size is 14.', {
      type: 'preference', title: 'Editor', tags: ['editor', 'font'], evidence_refs: ['ev-2'],
      sensitivity: 'personal', injection_policy: 'on_request', ...extraB,
    });
  }

  it('merges into the primary with the strictest policy, unioned evidence and tags, and journals it', async () => {
    await pair({ citations: [{ file: 'src/a.ts' }] }, { citations: [{ file: 'src/b.ts' }, { file: 'src/a.ts' }] });
    const result = await applyLifecycleOp({
      type: 'merge', ids: ['m1', 'm2'], content: 'Editor preference: Helix at font size 14.', reason: 'complementary',
    }, { ...REFLECT, key: 'plan-1' });

    expect(result).toMatchObject({ status: 'applied', outcome: 'merged' });
    if (result.status !== 'applied') throw new Error('unreachable');
    const merged = await getMemory('m1');
    expect(merged).toMatchObject({
      content: 'Editor preference: Helix at font size 14.',
      sensitivity: 'personal',
      injection_policy: 'on_request',
      derived_from: ['m2'],
    });
    expect(merged?.evidence_refs).toEqual(expect.arrayContaining(['ev-1', 'ev-2']));
    expect(merged?.tags).toEqual(expect.arrayContaining(['editor', 'font']));
    expect(merged?.citations?.map((citation) => citation.file).sort()).toEqual(['src/a.ts', 'src/b.ts']);
    expect(await getMemory('m2')).toBeNull();
    // A merge keeps no tombstone: the claim lives on in the merged record.
    expect(await findTombstone(root, 'Editor preference: font size is 14.', 'global')).toBeNull();
    const records = await journal(result.opId);
    expect(records.map((record) => record.status)).toEqual(['started', 'applied']);
    expect(records[1]).toMatchObject({
      action: 'merge', actor: 'reflect', memory_ids: ['m1', 'm2'], reason: 'complementary',
      after_revisions: { m2: 'deleted' },
    });
    const merge = (await readEvents(root, { memoryId: 'm1' })).find((event) => event.event === 'merged');
    expect(merge).toMatchObject({ op_id: result.opId, derived_from: ['m2'] });
    expect(merge?.session_id).toBeUndefined();
  });

  it('never relaxes: a normal sibling cannot lower the primary sensitivity', async () => {
    await pair({ sensitivity: 'confidential', injection_policy: 'on_request' }, { sensitivity: 'normal', injection_policy: 'automatic' });
    await applyLifecycleOp({ type: 'merge', ids: ['m1', 'm2'], content: 'Merged.', reason: 'same' }, REFLECT);
    expect(await getMemory('m1')).toMatchObject({ sensitivity: 'confidential', injection_policy: 'on_request' });
  });

  it('rolls back to both original records', async () => {
    await pair();
    const original1 = (await getMemory('m1'))!;
    const original2 = (await getMemory('m2'))!;
    const result = await applyLifecycleOp({ type: 'merge', ids: ['m1', 'm2'], content: 'Merged text.', reason: 'same' }, REFLECT);
    if (result.status !== 'applied') throw new Error('unreachable');

    const restored = await rollbackLifecycleOp(result.opId);
    expect(restored?.id).toBe('m1');
    expect((await getMemory('m1'))?.content).toBe(original1.content);
    expect((await getMemory('m1'))?.sensitivity).toBe(original1.sensitivity);
    expect((await getMemory('m2'))?.content).toBe(original2.content);
    expect((await getMemory('m2'))?.sensitivity).toBe('personal');
    expect(await rollbackLifecycleOp(result.opId)).toBeNull();
    const last = (await journal(result.opId)).at(-1);
    expect(last?.status).toBe('rolled_back');
  });

  it('refuses to cross type, tier, or project scope', async () => {
    await user('a', 'Fact A.');
    await user('b', 'Fact B.', { type: 'preference' });
    await user('c', 'Fact C.', { tier: 'project', project: 'orbit' });
    expect(await applyLifecycleOp({ type: 'merge', ids: ['a', 'b'], content: 'AB', reason: 'x' }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'scope-mismatch' });
    expect(await applyLifecycleOp({ type: 'merge', ids: ['a', 'c'], content: 'AC', reason: 'x' }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'scope-mismatch' });
    expect(await getMemory('a')).not.toBeNull();
    expect(await getMemory('c')).not.toBeNull();
  });

  it('drops a stale merge and leaves both records alone', async () => {
    await pair();
    const proposed = { m1: memoryRevision((await getMemory('m1'))!), m2: memoryRevision((await getMemory('m2'))!) };
    await updateMemory('m2', { content: 'Editor preference: font size is 16.' });

    const result = await applyLifecycleOp({
      type: 'merge', ids: ['m1', 'm2'], content: 'Merged.', reason: 'same', expectRevisions: proposed,
    }, REFLECT);

    expect(result).toMatchObject({ status: 'dropped', reason: 'stale' });
    expect((await getMemory('m1'))?.content).toBe('Editor preference: Helix is the main editor.');
    expect((await getMemory('m2'))?.content).toBe('Editor preference: font size is 16.');
  });

  it('is idempotent for a keyed op and rejects unknown ids and contested members', async () => {
    await pair();
    const op = { type: 'merge' as const, ids: ['m1', 'm2'], content: 'Merged once.', reason: 'same' };
    const ctx = { ...REFLECT, key: 'plan-7' };
    const first = await applyLifecycleOp(op, ctx);
    const second = await applyLifecycleOp(op, ctx);
    expect(first.status).toBe('applied');
    expect(second.status).toBe('duplicate');

    expect(await applyLifecycleOp({ type: 'merge', ids: ['m1', 'ghost'], content: 'x', reason: 'y' }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'unknown-id' });
    await user('n1', 'Contested one.');
    await user('n2', 'Other one.');
    await applyLifecycleOp({ type: 'contest', id: 'n1', reason: 'doubt' }, REFLECT);
    expect(await applyLifecycleOp({ type: 'merge', ids: ['n1', 'n2'], content: 'x', reason: 'y' }, REFLECT))
      .toMatchObject({ status: 'dropped', reason: 'invalid' });
  });

  it('resumes an interrupted merge on retry without losing the primary before-image', async () => {
    await pair();
    const original = (await getMemory('m1'))!;
    const ctx = { ...REFLECT, key: 'plan-crash' };
    const op = { type: 'merge' as const, ids: ['m1', 'm2'], content: 'Merged after a crash.', reason: 'same' };

    // The process dies after the primary is rewritten and before the sibling is removed.
    await expect(applyLifecycleOp(op, {
      ...ctx,
      deps: { deleteMemory: async () => { throw new Error('killed'); } },
    })).rejects.toThrow('killed');
    expect((await getMemory('m1'))?.content).toBe('Merged after a crash.');
    expect(await getMemory('m2')).not.toBeNull();
    const [started] = await journal((await readLifecycleOps(root))[0].op_id);
    expect(started.status).toBe('started');

    const retried = await applyLifecycleOp(op, ctx);
    expect(retried).toMatchObject({ status: 'applied', outcome: 'merged' });
    expect(await getMemory('m2')).toBeNull();

    if (retried.status !== 'applied') throw new Error('unreachable');
    await rollbackLifecycleOp(retried.opId);
    expect((await getMemory('m1'))?.content).toBe(original.content);
    expect(await getMemory('m2')).not.toBeNull();
  });

  it('repoints derived_from links of other memories at the merged record, and restores them on rollback', async () => {
    await pair();
    await extracted('d1', 'A deduction.', { level: 'deductive', derived_from: ['m2'] });
    const result = await applyLifecycleOp({ type: 'merge', ids: ['m1', 'm2'], content: 'Merged.', reason: 'same' }, REFLECT);
    if (result.status !== 'applied') throw new Error('unreachable');
    expect((await getMemory('d1'))?.derived_from).toEqual(['m1']);
    await rollbackLifecycleOp(result.opId);
    expect((await getMemory('d1'))?.derived_from).toEqual(['m2']);
  });
});

describe('restatement and corroboration (D7)', () => {
  it('counts a repeat from a new session once and ignores the same session', async () => {
    await extracted('f1', 'The user works at Quillfeather.', { session_id: 'sess-a' });
    expect(await recordRestatement('f1', { sessionId: 'sess-b', observer: 'claude-code:extract' }, ['t-1'])).toBe(true);
    expect(await recordRestatement('f1', { sessionId: 'sess-b', observer: 'claude-code:extract' }, ['t-2'])).toBe(false);
    expect(await recordRestatement('f1', { sessionId: 'sess-a', observer: 'claude-code:extract' })).toBe(false);

    const events = await readEvents(root, { memoryId: 'f1' });
    expect(events.filter((event) => event.event === 'restated')).toHaveLength(1);
    expect(corroborationCounts(events).get('f1')).toBe(2);
  });
});
