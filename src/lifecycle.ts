import { createHash } from 'crypto';
import { readFile, writeFile } from 'fs/promises';
import { relative } from 'path';
import matter from 'gray-matter';
import {
  resolveConflict,
  reevaluateContested,
  type ConflictRecord,
} from './conflict.js';
import { upsertMemoryEmbeddings } from './embeddings.js';
import {
  isSensitivityRelaxation,
  type MemoryInjectionPolicy,
  type MemorySensitivity,
} from './memory-schema.js';
import { logEvent, logLifecycleOp, readEvents, readLifecycleOps, type LifecycleOpRecord } from './provenance.js';
import {
  recoverInterruptedDeletes,
  purgeRemovedBeforeImages,
  rollbackLifecycleOp as rollbackDeleteOp,
} from './removal.js';
import { memoryRevision, StaleRevisionError } from './revision.js';
import {
  claimHash,
  readBeforeImage,
  removeBeforeImage,
  TombstonedClaimError,
  tombstoneScope,
  writeBeforeImage,
} from './tombstones.js';
import {
  deleteMemory,
  getMemory,
  getVaultPath,
  invalidateCache,
  parseMemoryFile,
  readAllMemories,
  saveMemory,
  supersedeMemory,
  updateMemory,
  withMemoryLock,
  withMemoryLocks,
  type Memory,
  type MemoryUpdatePatch,
} from './vault.js';

/**
 * The one module that changes memory (N7). Extraction, the MCP write tools, and
 * reflect (including the dream pass) hand it typed ops; it validates them,
 * recovers from races, and journals every outcome to `_provenance/lifecycle.jsonl`.
 *
 *   propose -> validate (D5) -> recheck revisions under the vault's own locks
 *     -> before-image for merge and delete (D3) -> apply through the vault
 *     functions -> journal -> reconcile embeddings and derived_from links
 *
 * Every op has a stable id from its inputs. Retrying an op whose effect is
 * still in place returns `duplicate` without writing.
 */

export { recoverInterruptedDeletes, purgeRemovedBeforeImages };

export type LifecycleActor = 'user' | 'extract' | 'reflect' | 'dream';

type SaveParams = Parameters<typeof saveMemory>[0];

/** Vault functions the module calls. Tests and the extraction runtime may substitute them. */
export interface LifecycleDeps {
  getVaultPath: typeof getVaultPath;
  getMemory: typeof getMemory;
  saveMemory: typeof saveMemory;
  updateMemory: typeof updateMemory;
  supersedeMemory: typeof supersedeMemory;
  deleteMemory: typeof deleteMemory;
}

export interface LifecycleContext {
  actor: LifecycleActor;
  /** Writer identity `<harness>:<channel>` passed to the vault. */
  observer?: string;
  sessionId?: string;
  /** Provenance source passed to the vault: `extract` for extraction, absent for direct writes. */
  source?: 'manual' | 'extract';
  /** Caller-supplied idempotency key, for example transcript key plus cursor plus action index. */
  key?: string;
  deps?: Partial<LifecycleDeps>;
}

export type LifecycleOp =
  | { type: 'create'; memory: SaveParams }
  | {
    type: 'update';
    id: string;
    patch: MemoryUpdatePatch;
    expectRevision?: string;
    evidenceRefs?: string[];
    /** A cited turn is the user's own, so the update can confirm a contested record. */
    userStated?: boolean;
  }
  | {
    type: 'merge';
    /** Primary first. The primary keeps its ID and file. */
    ids: string[];
    content: string;
    reason: string;
    expectRevisions?: Record<string, string>;
  }
  | {
    type: 'supersede';
    predecessorId: string;
    /** An existing active successor, or `replacement` to create one. */
    successorId?: string;
    replacement?: SaveParams;
    evidenceRefs?: string[];
    reason?: string;
    expectRevision?: string;
    userStated?: boolean;
  }
  | {
    type: 'retract';
    id: string;
    reason: string;
    evidenceRefs: string[];
    /** The claim being withdrawn. Checked against the record when `content` is given. */
    claim?: string;
    /** Replacement text: rewrite in place keeping the ID. Absent: delete when disproven. */
    content?: string;
    contradictedBy?: string;
    userStated?: boolean;
    expectRevision?: string;
  }
  | {
    type: 'contest';
    id: string;
    reason: string;
    evidenceRefs?: string[];
    expectRevision?: string;
  }
  | {
    /**
     * D16: two records disagree and no rule picks a winner. Both stay active.
     * Only the journal changes, so nothing is withheld from injection.
     */
    type: 'flag';
    ids: [string, string];
    /** The deterministic verdict reason. Part of the op id, so a repeat pass adds no second entry. */
    reason: string;
    /** Extra context for the journal, such as the model's description. Not part of the op id. */
    detail?: string;
    evidenceRefs?: string[];
    expectRevisions?: Record<string, string>;
  };

export type DropReason =
  | 'unknown-id'
  | 'stale'
  | 'tombstoned'
  | 'scope-mismatch'
  | 'no-evidence'
  | 'precedence'
  | 'invalid';

export type LifecycleOutcome =
  | 'created'
  | 'updated'
  | 'resolved'
  | 'merged'
  | 'superseded'
  | 'deleted'
  | 'rewritten'
  | 'contested'
  | 'flagged'
  | 'unchanged';

export type LifecycleResult =
  | {
    status: 'applied';
    opId: string;
    outcome: LifecycleOutcome;
    memory?: Memory;
    /** The record a supersede created or linked. */
    successor?: Memory;
    /** Journal op ids of the deletes a merge or retract performed. */
    deleteOpIds?: string[];
    reason?: string;
  }
  | { status: 'duplicate'; opId: string }
  | { status: 'dropped'; opId: string; reason: DropReason; detail: string };

const INFERRED_LEVELS = new Set(['deductive', 'inductive']);

/** Bindings are read at call time, so a caller that only needs some of them never touches the rest. */
function resolveDeps(ctx: LifecycleContext): LifecycleDeps {
  return {
    getVaultPath: (...args) => getVaultPath(...args),
    getMemory: (...args) => getMemory(...args),
    saveMemory: (...args) => saveMemory(...args),
    updateMemory: (...args) => updateMemory(...args),
    supersedeMemory: (...args) => supersedeMemory(...args),
    deleteMemory: (...args) => deleteMemory(...args),
    ...ctx.deps,
  };
}

/**
 * Injected vault functions are test doubles or the extraction runtime's own
 * wrappers. They do not honour the extra locking options, so those options are
 * only passed to the real functions.
 */
function usesRealVault(ctx: LifecycleContext): boolean {
  const real: Partial<Record<keyof LifecycleDeps, () => unknown>> = {
    saveMemory: () => saveMemory,
    updateMemory: () => updateMemory,
    supersedeMemory: () => supersedeMemory,
    deleteMemory: () => deleteMemory,
  };
  return Object.entries(ctx.deps ?? {}).every(([name, fn]) => {
    const original = real[name as keyof LifecycleDeps];
    return !original || original() === fn;
  });
}

function now(): string {
  return new Date().toISOString();
}

function digest(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

function normalized(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function safeRevision(memory: Memory | null | undefined): string | undefined {
  if (!memory || typeof memory.content !== 'string') return undefined;
  try {
    return memoryRevision(memory);
  } catch {
    return undefined;
  }
}

function toConflictRecord(memory: Memory): ConflictRecord {
  return {
    id: memory.id,
    tier: memory.tier,
    project: memory.canonical_project_id || memory.project || '',
    level: memory.level,
    observer: memory.observer,
    updated_by: memory.updated_by,
    source: memory.source,
    valid_from: memory.valid_from,
    observed_at: memory.observed_at,
  };
}

/**
 * Conflict record for a replacement that does not exist yet. An extracted
 * statement the conversation makes directly (level explicit or unset) is the
 * user's own later word, so it ranks with a user write and wins or loses on
 * date. An inferred one (deductive, inductive) keeps its level and ranks below.
 */
function replacementRecord(replacement: SaveParams, predecessor: Memory, ctx: LifecycleContext): ConflictRecord {
  const inferred = replacement.level !== undefined && INFERRED_LEVELS.has(replacement.level);
  const user = ctx.actor === 'user' || (ctx.actor === 'extract' && !inferred);
  return {
    id: replacement.id ?? 'replacement',
    tier: predecessor.tier,
    project: predecessor.canonical_project_id || predecessor.project || '',
    level: replacement.level ?? 'explicit',
    ...(user ? { source: 'manual' as const } : { observer: replacement.observer }),
    valid_from: replacement.valid_from,
    observed_at: replacement.observed_at ?? now(),
  };
}

function dropped(opId: string, reason: DropReason, detail: string): LifecycleResult {
  return { status: 'dropped', opId, reason, detail };
}

function evidenceOf(op: { evidenceRefs?: string[] }): string[] {
  return [...new Set(op.evidenceRefs ?? [])];
}

async function journal(
  vaultPath: string,
  record: Omit<LifecycleOpRecord, 'ts'>,
): Promise<void> {
  if (!vaultPath) return;
  await logLifecycleOp(vaultPath, { ts: now(), ...record }).catch(() => {});
}

/** The last journal record for an op, when its effect is still in place. */
async function findReplay(
  vaultPath: string,
  opId: string,
  d: LifecycleDeps,
): Promise<LifecycleOpRecord | null> {
  const history = await readLifecycleOps(vaultPath, { opId });
  const last = history[history.length - 1];
  if (!last || last.status !== 'applied' || !last.after_revisions) return null;
  for (const [id, revision] of Object.entries(last.after_revisions)) {
    const current = await d.getMemory(id);
    if (revision === 'deleted') {
      if (current) return null;
    } else if (!current || safeRevision(current) !== revision) {
      return null;
    }
  }
  return last;
}

function staleCheck(memory: Memory, expected: string | undefined): StaleRevisionError | null {
  if (expected === undefined) return null;
  const actual = memoryRevision(memory);
  return actual === expected ? null : new StaleRevisionError(memory.id, expected, actual);
}

/** Options for the real vault functions. Extras are left out for test doubles. */
function writeOpts(ctx: LifecycleContext, evidenceRefs: string[] | undefined, extra: Record<string, unknown> = {}) {
  return {
    ...(ctx.source ? { source: ctx.source } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.observer ? { observer: ctx.observer } : {}),
    ...(evidenceRefs?.length ? { evidenceRefs } : {}),
    ...(usesRealVault(ctx) ? extra : {}),
  };
}

export async function applyLifecycleOp(op: LifecycleOp, ctx: LifecycleContext): Promise<LifecycleResult> {
  const d = resolveDeps(ctx);
  // Journaling is best effort, so a vault path that cannot be resolved never blocks the write.
  let vaultPath = '';
  try {
    vaultPath = await d.getVaultPath();
  } catch {
    // keep going without a journal
  }
  switch (op.type) {
    case 'create': return applyCreate(op, ctx, d, vaultPath);
    case 'update': return applyUpdate(op, ctx, d, vaultPath);
    case 'merge': return applyMerge(op, ctx, d, vaultPath);
    case 'supersede': return applySupersede(op, ctx, d, vaultPath);
    case 'retract': return applyRetract(op, ctx, d, vaultPath);
    case 'contest': return applyContest(op, ctx, d, vaultPath);
    case 'flag': return applyFlag(op, ctx, d, vaultPath);
  }
}

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

async function applyCreate(
  op: Extract<LifecycleOp, { type: 'create' }>,
  ctx: LifecycleContext,
  d: LifecycleDeps,
  vaultPath: string,
): Promise<LifecycleResult> {
  const params = op.memory;
  const identity = params.id ?? `${params.type}:${params.tier ?? 'global'}:${params.project ?? ''}:${normalized(params.content)}`;
  const opId = `create-${digest(['create', ctx.key ?? '', identity])}`;
  if (params.id) {
    const replay = await findReplay(vaultPath, opId, d);
    if (replay) return { status: 'duplicate', opId };
  }
  try {
    const memory = await d.saveMemory({ ...params, ...(usesRealVault(ctx) ? { op_id: opId } : {}) });
    await journal(vaultPath, {
      op_id: opId,
      action: 'create',
      status: 'applied',
      actor: ctx.actor,
      memory_id: memory.id,
      memory_ids: [memory.id],
      evidence_refs: params.evidence_refs,
      reason: 'create',
      after_revisions: revisionMap({ [memory.id]: memory }),
    });
    return { status: 'applied', opId, outcome: 'created', memory };
  } catch (error) {
    if (error instanceof TombstonedClaimError) {
      await journal(vaultPath, { op_id: opId, action: 'create', status: 'dropped', actor: ctx.actor, reason: 'tombstoned', claim_hash: error.tombstone.claim_hash });
      return dropped(opId, 'tombstoned', error.message);
    }
    throw error;
  }
}

function revisionMap(memories: Record<string, Memory | null | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, memory] of Object.entries(memories)) {
    const revision = memory === null ? 'deleted' : safeRevision(memory);
    if (revision) out[id] = revision;
  }
  return out;
}

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------

async function applyUpdate(
  op: Extract<LifecycleOp, { type: 'update' }>,
  ctx: LifecycleContext,
  d: LifecycleDeps,
  vaultPath: string,
): Promise<LifecycleResult> {
  const target = await d.getMemory(op.id);
  if (!target) return dropped(`update-${digest(['update', op.id])}`, 'unknown-id', `Memory ${op.id} does not exist.`);
  const before = safeRevision(target);
  const opId = `update-${digest(['update', ctx.key ?? '', op.id, op.patch, ctx.key ? '' : before ?? ''])}`;
  const stale = staleCheck(target, op.expectRevision);
  if (stale) {
    await journal(vaultPath, { op_id: opId, action: 'update', status: 'dropped', actor: ctx.actor, memory_id: op.id, reason: 'stale' });
    return dropped(opId, 'stale', stale.message);
  }
  if (await findReplay(vaultPath, opId, d)) return { status: 'duplicate', opId };

  const patch: MemoryUpdatePatch = { ...op.patch };
  let outcome: LifecycleOutcome = 'updated';
  if (target.status === 'contested' && patch.status === undefined) {
    // D6: new evidence re-evaluates a contested record. Only the user's own
    // statement resolves it; a model-only update leaves it contested.
    const confirmed = (ctx.actor === 'user' && patch.content !== undefined) ||
      (ctx.actor === 'extract' && op.userStated === true);
    if (confirmed) {
      const verdict = reevaluateContested(toConflictRecord(target), { kind: 'statement', stance: 'confirm', by: 'user' });
      if (verdict.action === 'resolve' && verdict.winner === target.id) {
        patch.status = 'active';
        outcome = 'resolved';
      }
    }
  }
  if (patch.status === 'contested' && patch.contested_reason === undefined) {
    patch.contested_reason = `marked contested by ${ctx.observer ?? ctx.actor}`;
  }

  try {
    const updated = await d.updateMemory(
      op.id,
      patch,
      writeOpts(ctx, op.evidenceRefs, { opId, ...(op.expectRevision ? { expectRevision: op.expectRevision } : {}) }),
    );
    if (!updated) return dropped(opId, 'unknown-id', `Memory ${op.id} disappeared.`);
    await journal(vaultPath, {
      op_id: opId,
      action: outcome === 'resolved' ? 'resolve' : 'update',
      status: 'applied',
      actor: ctx.actor,
      memory_id: op.id,
      memory_ids: [op.id],
      evidence_refs: op.evidenceRefs,
      reason: outcome === 'resolved' ? 'new user evidence resolved the contested record' : 'update',
      before_revisions: before ? { [op.id]: before } : undefined,
      after_revisions: revisionMap({ [op.id]: updated }),
    });
    return { status: 'applied', opId, outcome, memory: updated };
  } catch (error) {
    return dropFromError(error, vaultPath, opId, 'update', ctx, op.id);
  }
}

async function dropFromError(
  error: unknown,
  vaultPath: string,
  opId: string,
  action: LifecycleOpRecord['action'],
  ctx: LifecycleContext,
  memoryId: string,
): Promise<LifecycleResult> {
  if (error instanceof StaleRevisionError) {
    await journal(vaultPath, { op_id: opId, action, status: 'dropped', actor: ctx.actor, memory_id: memoryId, reason: 'stale' });
    return dropped(opId, 'stale', error.message);
  }
  if (error instanceof TombstonedClaimError) {
    await journal(vaultPath, { op_id: opId, action, status: 'dropped', actor: ctx.actor, memory_id: memoryId, reason: 'tombstoned', claim_hash: error.tombstone.claim_hash });
    return dropped(opId, 'tombstoned', error.message);
  }
  throw error;
}

// ---------------------------------------------------------------------------
// contest
// ---------------------------------------------------------------------------

async function applyContest(
  op: Extract<LifecycleOp, { type: 'contest' }>,
  ctx: LifecycleContext,
  d: LifecycleDeps,
  vaultPath: string,
): Promise<LifecycleResult> {
  const target = await d.getMemory(op.id);
  if (!target) return dropped(`contest-${digest(['contest', op.id])}`, 'unknown-id', `Memory ${op.id} does not exist.`);
  const before = safeRevision(target);
  const opId = `contest-${digest(['contest', ctx.key ?? '', op.id, op.reason, ctx.key ? '' : before ?? ''])}`;
  const stale = staleCheck(target, op.expectRevision);
  if (stale) {
    await journal(vaultPath, { op_id: opId, action: 'contest', status: 'dropped', actor: ctx.actor, memory_id: op.id, reason: 'stale' });
    return dropped(opId, 'stale', stale.message);
  }
  if (!op.reason.trim()) return dropped(opId, 'invalid', 'A contest needs a recorded reason.');
  if (target.status === 'contested') return { status: 'applied', opId, outcome: 'unchanged', memory: target };
  if (target.status !== 'active') {
    return dropped(opId, 'invalid', `Cannot contest a ${target.status} memory.`);
  }
  try {
    const updated = await d.updateMemory(
      op.id,
      { status: 'contested', contested_reason: op.reason },
      writeOpts(ctx, op.evidenceRefs, { opId, ...(op.expectRevision ? { expectRevision: op.expectRevision } : {}) }),
    );
    if (!updated) return dropped(opId, 'unknown-id', `Memory ${op.id} disappeared.`);
    await journal(vaultPath, {
      op_id: opId,
      action: 'contest',
      status: 'applied',
      actor: ctx.actor,
      memory_id: op.id,
      memory_ids: [op.id],
      reason: op.reason,
      evidence_refs: op.evidenceRefs,
      before_revisions: before ? { [op.id]: before } : undefined,
      after_revisions: revisionMap({ [op.id]: updated }),
    });
    return { status: 'applied', opId, outcome: 'contested', memory: updated, reason: op.reason };
  } catch (error) {
    return dropFromError(error, vaultPath, opId, 'contest', ctx, op.id);
  }
}

// ---------------------------------------------------------------------------
// flag
// ---------------------------------------------------------------------------

async function applyFlag(
  op: Extract<LifecycleOp, { type: 'flag' }>,
  ctx: LifecycleContext,
  d: LifecycleDeps,
  vaultPath: string,
): Promise<LifecycleResult> {
  const ids = [...op.ids].sort();
  // Sorted pair plus the reason: the same disagreement hashes to the same op id on every pass.
  const opId = `flag-${digest(['flag', ids, op.reason])}`;
  if (ids[0] === ids[1]) return dropped(opId, 'invalid', 'A flag needs two different records.');
  if (!op.reason.trim()) return dropped(opId, 'invalid', 'A flag needs a recorded reason.');
  const members: Memory[] = [];
  for (const id of ids) {
    const memory = await d.getMemory(id);
    if (!memory) return dropped(opId, 'unknown-id', `Memory ${id} does not exist.`);
    members.push(memory);
  }
  for (const memory of members) {
    const stale = staleCheck(memory, op.expectRevisions?.[memory.id]);
    if (stale) {
      await journal(vaultPath, { op_id: opId, action: 'flag', status: 'dropped', actor: ctx.actor, memory_ids: ids, reason: 'stale' });
      return dropped(opId, 'stale', stale.message);
    }
  }
  if (members.some((memory) => memory.status !== 'active')) {
    return dropped(opId, 'invalid', 'Only active records are flagged.');
  }
  if (vaultPath) {
    const history = await readLifecycleOps(vaultPath, { opId });
    if (history.some((record) => record.status === 'applied')) return { status: 'duplicate', opId };
  }
  await journal(vaultPath, {
    op_id: opId,
    action: 'flag',
    status: 'applied',
    actor: ctx.actor,
    memory_id: ids[0],
    memory_ids: ids,
    reason: op.detail?.trim() ? `${op.reason} (${op.detail.trim()})` : op.reason,
    evidence_refs: evidenceOf(op),
    before_revisions: Object.fromEntries(members.flatMap((memory) => {
      const revision = safeRevision(memory);
      return revision ? [[memory.id, revision]] : [];
    })),
  });
  return { status: 'applied', opId, outcome: 'flagged', reason: op.reason };
}

// ---------------------------------------------------------------------------
// retract
// ---------------------------------------------------------------------------

/** D1: a delete needs a higher-trust contradicting record or an explicit user retraction. */
function contradicts(target: Memory, other: Memory | null): { ok: boolean; why: string } {
  if (!other) return { ok: false, why: 'the contradicting record does not exist' };
  if (other.status !== 'active') return { ok: false, why: 'the contradicting record is not active' };
  const result = resolveConflict(toConflictRecord(target), toConflictRecord(other));
  if (result.outcome === 'winner' && result.winner === other.id && result.step === 'trust') {
    return { ok: true, why: result.reason };
  }
  return { ok: false, why: result.outcome === 'winner' ? `not decided by trust (${result.step})` : `outcome ${result.outcome}` };
}

async function applyRetract(
  op: Extract<LifecycleOp, { type: 'retract' }>,
  ctx: LifecycleContext,
  d: LifecycleDeps,
  vaultPath: string,
): Promise<LifecycleResult> {
  // A keyed op has a state-independent id, so a retry after a delete is found before the record is looked up.
  if (ctx.key) {
    const keyed = `retract-${digest(['retract', ctx.key, op.id, op.content ?? '', op.claim ?? '', ''])}`;
    if (await findReplay(vaultPath, keyed, d)) return { status: 'duplicate', opId: keyed };
  }
  const target = await d.getMemory(op.id);
  if (!target) return dropped(`retract-${digest(['retract', op.id])}`, 'unknown-id', `Memory ${op.id} does not exist.`);
  const before = safeRevision(target);
  const opId = `retract-${digest(['retract', ctx.key ?? '', op.id, op.content ?? '', op.claim ?? '', ctx.key ? '' : before ?? ''])}`;
  const stale = staleCheck(target, op.expectRevision);
  if (stale) {
    await journal(vaultPath, { op_id: opId, action: 'retract', status: 'dropped', actor: ctx.actor, memory_id: op.id, reason: 'stale' });
    return dropped(opId, 'stale', stale.message);
  }
  if (await findReplay(vaultPath, opId, d)) return { status: 'duplicate', opId };
  if (!op.reason.trim()) return dropped(opId, 'invalid', 'A retraction needs a recorded reason.');
  if (ctx.actor !== 'user' && op.evidenceRefs.length === 0) {
    return dropped(opId, 'no-evidence', 'A retraction must cite evidence.');
  }

  const userRetraction = ctx.actor === 'user' || (ctx.actor === 'extract' && op.userStated === true);
  let disproof: { ok: boolean; why: string } = { ok: userRetraction, why: 'explicit user retraction' };
  if (!userRetraction && op.contradictedBy) {
    const other = await d.getMemory(op.contradictedBy);
    const sameScope = other &&
      other.tier === target.tier &&
      (other.canonical_project_id || '') === (target.canonical_project_id || '');
    disproof = sameScope ? contradicts(target, other) : { ok: false, why: 'the contradicting record is in another scope' };
    if (disproof.ok) disproof.why = `contradicted by ${op.contradictedBy}: ${disproof.why}`;
  }

  if (!disproof.ok) {
    // Model-only doubt: reversible and withheld from injection, never deleted.
    const result = await applyContest(
      {
        type: 'contest',
        id: op.id,
        reason: `retraction proposed without disproof: ${op.reason}`,
        evidenceRefs: op.evidenceRefs,
        ...(op.expectRevision ? { expectRevision: op.expectRevision } : {}),
      },
      { ...ctx, key: ctx.key ? `${ctx.key}:contest` : undefined },
      d,
      vaultPath,
    );
    return result;
  }

  try {
    if (op.content !== undefined) {
      const evidence = [...new Set([...(target.evidence_refs ?? []), ...op.evidenceRefs])];
      const updated = await d.updateMemory(
        op.id,
        { content: op.content, evidence_refs: evidence },
        writeOpts(ctx, op.evidenceRefs, { opId, ...(op.expectRevision ? { expectRevision: op.expectRevision } : {}) }),
      );
      if (!updated) return dropped(opId, 'unknown-id', `Memory ${op.id} disappeared.`);
      await journal(vaultPath, {
        op_id: opId,
        action: 'retract',
        status: 'applied',
        actor: ctx.actor,
        memory_id: op.id,
        memory_ids: [op.id],
        reason: `${op.reason} (claim rewrite; ${disproof.why})`,
        evidence_refs: op.evidenceRefs,
        before_revisions: before ? { [op.id]: before } : undefined,
        after_revisions: revisionMap({ [op.id]: updated }),
      });
      return { status: 'applied', opId, outcome: 'rewritten', memory: updated, reason: disproof.why };
    }

    const deleteOpId = `del-${digest(['delete', opId])}`;
    const removed = await d.deleteMemory(op.id, {
      reason: op.reason,
      evidence: op.evidenceRefs,
      ...(usesRealVault(ctx) ? { opId: deleteOpId, ...(op.expectRevision ? { expectRevision: op.expectRevision } : {}) } : {}),
    });
    if (!removed) return dropped(opId, 'unknown-id', `Memory ${op.id} disappeared.`);
    await journal(vaultPath, {
      op_id: opId,
      action: 'retract',
      status: 'applied',
      actor: ctx.actor,
      memory_id: op.id,
      memory_ids: [op.id],
      reason: `${op.reason} (${disproof.why})`,
      evidence_refs: op.evidenceRefs,
      target_op_id: deleteOpId,
      delete_op_ids: [deleteOpId],
      before_revisions: before ? { [op.id]: before } : undefined,
      after_revisions: { [op.id]: 'deleted' },
    });
    return { status: 'applied', opId, outcome: 'deleted', deleteOpIds: [deleteOpId], reason: disproof.why };
  } catch (error) {
    return dropFromError(error, vaultPath, opId, 'retract', ctx, op.id);
  }
}

// ---------------------------------------------------------------------------
// supersede
// ---------------------------------------------------------------------------

async function applySupersede(
  op: Extract<LifecycleOp, { type: 'supersede' }>,
  ctx: LifecycleContext,
  d: LifecycleDeps,
  vaultPath: string,
): Promise<LifecycleResult> {
  const predecessor = await d.getMemory(op.predecessorId);
  const probeId = `supersede-${digest(['supersede', op.predecessorId])}`;
  if (!predecessor) return dropped(probeId, 'unknown-id', `Memory ${op.predecessorId} does not exist.`);
  const before = safeRevision(predecessor);
  const successorKey = op.successorId ?? op.replacement?.id ?? (op.replacement ? normalized(op.replacement.content) : '');
  const opId = `supersede-${digest(['supersede', ctx.key ?? '', op.predecessorId, successorKey, ctx.key ? '' : before ?? ''])}`;
  const stale = staleCheck(predecessor, op.expectRevision);
  if (stale) {
    await journal(vaultPath, { op_id: opId, action: 'supersede', status: 'dropped', actor: ctx.actor, memory_id: op.predecessorId, reason: 'stale' });
    return dropped(opId, 'stale', stale.message);
  }
  if (!op.successorId && !op.replacement) return dropped(opId, 'invalid', 'A supersession needs a successor or a replacement.');

  let existingSuccessor: Memory | null = null;
  if (op.successorId) {
    existingSuccessor = await d.getMemory(op.successorId);
    if (!existingSuccessor) return dropped(opId, 'unknown-id', `Memory ${op.successorId} does not exist.`);
  } else if (op.replacement?.id) {
    existingSuccessor = await d.getMemory(op.replacement.id);
  }
  if (existingSuccessor) {
    const mismatch = existingSuccessor.tier !== predecessor.tier ||
      (existingSuccessor.canonical_project_id || '') !== (predecessor.canonical_project_id || '');
    if (mismatch) return dropped(opId, 'scope-mismatch', 'Supersession cannot cross memory scopes.');
  }
  if (await findReplay(vaultPath, opId, d)) return { status: 'duplicate', opId };
  if (ctx.actor !== 'user' && !op.reason?.trim() && evidenceOf(op).length === 0) {
    return dropped(opId, 'no-evidence', 'A model-proposed supersession must cite evidence or give a reason.');
  }

  // D4 precedence. A user's own link is not second-guessed.
  let contested: { reason: string } | null = null;
  if (ctx.actor !== 'user') {
    const successorRecord = existingSuccessor
      ? toConflictRecord(existingSuccessor)
      : replacementRecord(op.replacement!, predecessor, ctx);
    const predecessorRecord = toConflictRecord(predecessor);
    if (predecessor.status === 'contested') {
      const verdict = reevaluateContested(predecessorRecord, { kind: 'record', record: successorRecord });
      if (verdict.action === 'keep_contested') {
        return dropped(opId, 'precedence', `contested record stays contested: ${verdict.reason}`);
      }
      if (verdict.winner !== successorRecord.id) {
        return dropped(opId, 'precedence', `new record does not win: ${verdict.reason}`);
      }
    } else {
      const verdict = resolveConflict(successorRecord, predecessorRecord);
      if (verdict.outcome === 'winner' && verdict.winner !== successorRecord.id) {
        await journal(vaultPath, { op_id: opId, action: 'supersede', status: 'dropped', actor: ctx.actor, memory_id: op.predecessorId, reason: `precedence: ${verdict.reason}` });
        return dropped(opId, 'precedence', `the existing record outranks the replacement: ${verdict.reason}`);
      }
      if (verdict.outcome === 'contested') contested = { reason: verdict.reason };
      if (verdict.outcome === 'no_conflict' || verdict.outcome === 'scope_override') {
        return dropped(opId, 'scope-mismatch', verdict.reason);
      }
    }
  }

  let created: Memory | null = null;
  try {
    let successor = existingSuccessor;
    if (!successor) {
      successor = created = await d.saveMemory({
        ...op.replacement!,
        ...(contested ? { status: 'contested' as const, contested_reason: contested.reason } : {}),
        ...(usesRealVault(ctx) ? { op_id: opId } : {}),
      });
    }
    if (contested) {
      // D6: no rule picks a winner. Both records are contested with the reason; nothing is superseded.
      await d.updateMemory(
        predecessor.id,
        { status: 'contested', contested_reason: contested.reason },
        writeOpts(ctx, evidenceOf(op), { opId }),
      );
      await journal(vaultPath, {
        op_id: opId,
        action: 'contest',
        status: 'applied',
        actor: ctx.actor,
        memory_id: predecessor.id,
        memory_ids: [predecessor.id, successor.id],
        reason: contested.reason,
        evidence_refs: evidenceOf(op),
        before_revisions: before ? { [predecessor.id]: before } : undefined,
      });
      return { status: 'applied', opId, outcome: 'contested', memory: predecessor, successor, reason: contested.reason };
    }
    const result = await d.supersedeMemory(
      predecessor.id,
      successor.id,
      {
        ...(evidenceOf(op).length ? { evidenceRefs: evidenceOf(op) } : {}),
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(usesRealVault(ctx)
          ? { opId, expectRevisions: { ...(op.expectRevision ? { predecessor: op.expectRevision } : {}) } }
          : {}),
      } as Parameters<typeof supersedeMemory>[2],
    );
    if (!result) {
      return dropped(opId, 'unknown-id', 'The predecessor or successor disappeared.');
    }
    await journal(vaultPath, {
      op_id: opId,
      action: 'supersede',
      status: 'applied',
      actor: ctx.actor,
      memory_id: predecessor.id,
      memory_ids: [predecessor.id, successor.id],
      reason: op.reason ?? 'supersede',
      evidence_refs: evidenceOf(op),
      before_revisions: before ? { [predecessor.id]: before } : undefined,
      after_revisions: revisionMap({ [predecessor.id]: result.predecessor, [successor.id]: result.successor }),
    });
    return {
      status: 'applied',
      opId,
      outcome: result.changed === false ? 'unchanged' : 'superseded',
      memory: result.predecessor,
      successor: result.successor ?? successor,
    };
  } catch (error) {
    if (created && error instanceof StaleRevisionError) {
      // The successor was created for a supersession that no longer applies.
      await d.deleteMemory(created.id, { reason: 'orphaned by a stale supersession', tombstone: false }).catch(() => {});
    }
    return dropFromError(error, vaultPath, opId, 'supersede', ctx, op.predecessorId);
  }
}

// ---------------------------------------------------------------------------
// merge
// ---------------------------------------------------------------------------

function stricterSensitivity(values: MemorySensitivity[]): MemorySensitivity {
  return values.reduce((a, b) => (isSensitivityRelaxation(a, b) ? a : b));
}

function stricterPolicy(values: MemoryInjectionPolicy[]): MemoryInjectionPolicy {
  return values.some((value) => value === 'on_request') ? 'on_request' : 'automatic';
}

function unionCitations(members: Memory[]): NonNullable<Memory['citations']> {
  const seen = new Set<string>();
  const out: NonNullable<Memory['citations']> = [];
  for (const member of members) {
    for (const citation of member.citations ?? []) {
      const key = JSON.stringify(citation);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(citation);
    }
  }
  return out;
}

function mergeScope(memory: Memory): string {
  return `${memory.tier}:${memory.canonical_project_id || ''}:${memory.type}`;
}

async function applyMerge(
  op: Extract<LifecycleOp, { type: 'merge' }>,
  ctx: LifecycleContext,
  d: LifecycleDeps,
  vaultPath: string,
): Promise<LifecycleResult> {
  const ids = [...new Set(op.ids)];
  const probeId = `merge-${digest(['merge', ids])}`;
  if (ctx.key) {
    const keyed = `merge-${digest(['merge', ctx.key, ids, normalized(op.content), ''])}`;
    if (await findReplay(vaultPath, keyed, d)) return { status: 'duplicate', opId: keyed };
  }
  if (ids.length < 2) return dropped(probeId, 'invalid', 'A merge needs at least two distinct memories.');
  if (!op.content.trim()) return dropped(probeId, 'invalid', 'A merge needs the merged text.');
  if (!op.reason.trim()) return dropped(probeId, 'no-evidence', 'A merge needs a recorded reason.');
  const loaded = await Promise.all(ids.map((id) => d.getMemory(id)));
  const missing = ids.filter((_, index) => !loaded[index]);
  if (missing.length) return dropped(probeId, 'unknown-id', `Unknown memory: ${missing.join(', ')}`);
  const members = loaded as Memory[];
  const [primary, ...siblings] = members;
  if (members.some((member) => mergeScope(member) !== mergeScope(primary))) {
    return dropped(probeId, 'scope-mismatch', 'A merge never crosses type, tier, or project scope.');
  }
  const before: Record<string, string> = {};
  for (const member of members) {
    const revision = safeRevision(member);
    if (revision) before[member.id] = revision;
  }
  const opId = `merge-${digest(['merge', ctx.key ?? '', ids, normalized(op.content), ctx.key ? '' : before])}`;
  for (const member of members) {
    const expected = op.expectRevisions?.[member.id];
    const stale = staleCheck(member, expected);
    if (stale) {
      await journal(vaultPath, { op_id: opId, action: 'merge', status: 'dropped', actor: ctx.actor, memory_ids: ids, reason: 'stale' });
      return dropped(opId, 'stale', stale.message);
    }
  }
  if (await findReplay(vaultPath, opId, d)) return { status: 'duplicate', opId };
  if (members.some((member) => member.status !== 'active')) {
    return dropped(opId, 'invalid', 'Only active memories are merged.');
  }

  const history = await readLifecycleOps(vaultPath, { opId });
  const resuming = history.length > 0 && history[history.length - 1].status === 'started';
  const siblingDeleteIds = siblings.map((_, index) => `del-${digest(['merge-sibling', opId, index])}`);
  const primaryBeforeOp = `${opId}-primary`;
  const siblingIds = siblings.map((member) => member.id);

  try {
    return await withMemoryLocks(vaultPath, ids, async () => {
      // Recheck under the locks: nothing may have changed since validation.
      const fresh = await Promise.all(ids.map((id) => d.getMemory(id)));
      if (!resuming) {
        for (const [index, id] of ids.entries()) {
          const current = fresh[index];
          if (!current || safeRevision(current) !== before[id]) {
            throw new StaleRevisionError(id, before[id] ?? '', current ? safeRevision(current) ?? '' : 'missing');
          }
        }
      }

      const record: Omit<LifecycleOpRecord, 'ts' | 'status'> = {
        op_id: opId,
        action: 'merge',
        actor: ctx.actor,
        memory_id: primary.id,
        memory_ids: ids,
        reason: op.reason,
        evidence_refs: ids,
        delete_op_ids: siblingDeleteIds,
        primary_before_op: primaryBeforeOp,
        before_revisions: before,
      };
      await journal(vaultPath, { ...record, status: 'started' });

      // D3: the primary's pre-merge file, written once, before anything changes.
      if (!(await readBeforeImage(vaultPath, primaryBeforeOp))) {
        const raw = await readFile(primary.filePath, 'utf-8');
        await writeBeforeImage(vaultPath, {
          op_id: primaryBeforeOp,
          memory_id: primary.id,
          ts: now(),
          scope: tombstoneScope(primary.tier, primary.canonical_project_id),
          claim_hash: claimHash(primary.content),
          rel_path: relative(vaultPath, primary.filePath),
          raw,
        });
      }

      const evidence = [...new Set(members.flatMap((member) => member.evidence_refs ?? []))];
      const citations = unionCitations(members);
      const derivedFrom = [...new Set(members.flatMap((member, index) => [
        ...(member.derived_from ?? []),
        ...(index === 0 ? [] : [member.id]),
      ]))].filter((id) => id !== primary.id);
      const patch: MemoryUpdatePatch = {
        content: op.content.trim(),
        tags: [...new Set(members.flatMap((member) => member.tags ?? []))],
        derived_from: derivedFrom,
        evidence_refs: evidence,
        // Strictest policy wins (D4 rule of the plan): never relax what any member held back.
        sensitivity: stricterSensitivity(members.map((member) => member.sensitivity)),
        injection_policy: stricterPolicy(members.map((member) => member.injection_policy)),
        ...(citations.length ? { citations } : {}),
      };
      const updated = await d.updateMemory(primary.id, patch, {
        observer: ctx.observer ?? `nexus:${ctx.actor}`,
        lockHeld: true,
        opId,
      } as Parameters<typeof updateMemory>[2]);
      if (!updated) throw new StaleRevisionError(primary.id, before[primary.id] ?? '', 'missing');

      for (const [index, sibling] of siblings.entries()) {
        await d.deleteMemory(sibling.id, {
          reason: `merged into ${primary.id}: ${op.reason}`,
          evidence: [primary.id],
          opId: siblingDeleteIds[index],
          tombstone: false,
          lockHeld: true,
        });
      }

      const reconciled = await reconcileDerivedFrom(siblingIds, primary.id, d);
      // No session or observer: an internal merge is not an independent source (D7).
      await logEvent(vaultPath, {
        ts: now(),
        memory_id: primary.id,
        event: 'merged',
        op_id: opId,
        derived_from: siblingIds,
      }).catch(() => {});
      invalidateCache();
      await journal(vaultPath, {
        ...record,
        status: 'applied',
        after_revisions: {
          ...revisionMap({ [primary.id]: updated }),
          ...Object.fromEntries(siblingIds.map((id) => [id, 'deleted'])),
        },
        ...(Object.keys(reconciled).length ? { reconciled_derived_from: reconciled } : {}),
      });
      return {
        status: 'applied' as const,
        opId,
        outcome: 'merged' as const,
        memory: updated,
        deleteOpIds: siblingDeleteIds,
      };
    });
  } catch (error) {
    return dropFromError(error, vaultPath, opId, 'merge', ctx, primary.id);
  }
}

/** Other memories that derived from a merged-away record now derive from the merged one. */
async function reconcileDerivedFrom(
  removedIds: string[],
  primaryId: string,
  d: LifecycleDeps,
): Promise<Record<string, string[]>> {
  const changed: Record<string, string[]> = {};
  let all: Memory[];
  try {
    all = await readAllMemories(await d.getVaultPath(), { bypassCache: true });
  } catch {
    return changed;
  }
  for (const memory of all) {
    if (memory.id === primaryId) continue;
    const links = memory.derived_from ?? [];
    if (!links.some((id) => removedIds.includes(id))) continue;
    const next = [...new Set(links.map((id) => (removedIds.includes(id) ? primaryId : id)))];
    const updated = await d.updateMemory(memory.id, { derived_from: next }, { observer: 'nexus:lifecycle' }).catch(() => null);
    if (updated) changed[memory.id] = links;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// rollback
// ---------------------------------------------------------------------------

/**
 * Roll back a lifecycle op by id. A delete op restores its before-image. A
 * merge op restores the merged-away records and the primary's pre-merge file.
 * Returns the restored (primary) memory, or null if the op was already rolled back.
 */
export async function rollbackLifecycleOp(opId: string): Promise<Memory | null> {
  const vaultPath = await getVaultPath();
  const history = await readLifecycleOps(vaultPath, { opId });
  const merge = [...history].reverse().find((record) => record.action === 'merge');
  if (!merge) return rollbackDeleteOp(opId);
  if (history[history.length - 1].status === 'rolled_back') return null;

  for (const deleteOpId of merge.delete_op_ids ?? []) {
    const deleteHistory = await readLifecycleOps(vaultPath, { opId: deleteOpId });
    if (deleteHistory.length === 0) continue;
    if (deleteHistory[deleteHistory.length - 1].status === 'rolled_back') continue;
    if (!(await readBeforeImage(vaultPath, deleteOpId))) continue;
    await rollbackDeleteOp(deleteOpId);
  }

  const primaryOp = merge.primary_before_op ?? `${opId}-primary`;
  const image = await readBeforeImage(vaultPath, primaryOp);
  if (!image) throw new Error(`The before-image for merge ${opId} was purged or is missing; it cannot be rolled back.`);
  const restored = await withMemoryLock(vaultPath, image.memory_id, async () => {
    const target = (await getMemory(image.memory_id))?.filePath;
    if (!target) throw new Error(`Memory ${image.memory_id} no longer exists; refusing to recreate the merge target.`);
    await writeFile(target, image.raw, 'utf-8');
    // gray-matter caches parses by raw text and hands out the same `data` object, which
    // updateMemory mutates in place. The restored text is the pre-merge text, so a stale
    // cache entry would resurrect merged frontmatter.
    (matter as unknown as { clearCache?: () => void }).clearCache?.();
    invalidateCache();
    const memory = parseMemoryFile(target, image.raw);
    await upsertMemoryEmbeddings(vaultPath, memory).catch(() => {});
    return memory;
  });
  for (const [id, links] of Object.entries(merge.reconciled_derived_from ?? {})) {
    await updateMemory(id, { derived_from: links }, { observer: 'nexus:lifecycle' }).catch(() => null);
  }
  await removeBeforeImage(vaultPath, primaryOp);
  const { ts: _ts, ...mergeRecord } = merge;
  await journal(vaultPath, { ...mergeRecord, status: 'rolled_back' });
  await logEvent(vaultPath, { ts: now(), memory_id: restored.id, event: 'edited', fields: ['content'], op_id: opId }).catch(() => {});
  return restored;
}

// ---------------------------------------------------------------------------
// restatement
// ---------------------------------------------------------------------------

/**
 * A new source states an existing fact again. Records a `restated` provenance
 * event that corroboration counts (D7) once per session. A session that already
 * stated the fact, and retrieval or injection, add nothing.
 */
export async function recordRestatement(
  memoryId: string,
  ctx: Pick<LifecycleContext, 'sessionId' | 'observer'>,
  evidenceRefs: string[] = [],
  vaultPathOverride?: string,
): Promise<boolean> {
  const vaultPath = vaultPathOverride ?? await getVaultPath();
  const prior = await readEvents(vaultPath, { memoryId });
  if (ctx.sessionId && prior.some((event) => (
    event.session_id === ctx.sessionId && ['created', 'edited', 'merged', 'derived', 'restated'].includes(event.event)
  ))) {
    return false;
  }
  if (!ctx.sessionId && !ctx.observer) return false;
  await logEvent(vaultPath, {
    ts: now(),
    memory_id: memoryId,
    event: 'restated',
    source: 'extract',
    ...(ctx.sessionId ? { session_id: ctx.sessionId } : {}),
    ...(ctx.observer ? { observer: ctx.observer } : {}),
    ...(evidenceRefs.length ? { evidence_refs: evidenceRefs } : {}),
  });
  return true;
}
