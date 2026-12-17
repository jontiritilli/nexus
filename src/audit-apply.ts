import { open, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  deleteMemory,
  getVaultPath,
  invalidateCache,
  listCanonicalMemoryFiles,
  moveMemory,
  readAllMemories,
  repairMemoryMetadata,
  supersedeMemory,
  updateMemory,
  type Memory,
} from './vault.js';
import { addProjectAlias, readRawProjectAliases, removeProjectAlias } from './project.js';
import { removeEmbedding, rebuildIndex, upsertMemoryEmbeddings } from './embeddings.js';
import {
  verifyHistoricalRetrieval,
  type HistoricalRetrievalVerification,
} from './audit-verify.js';
import {
  AUDIT_ACTION_TYPES,
  computePlanHash,
  fingerprintVault,
  isAutoApprovable,
  POLICY_MIGRATION_SOURCE,
  memoryToAuditState,
  readAuditPlan,
  rewriteAuditPlan,
  sha256,
  stableAuditState,
  stableJson,
  topologicallySortActions,
  type AuditAction,
  type AuditMemoryState,
  type AuditPlan,
} from './audit-plan.js';

const MIGRATION_DIR = '_migrations';
const PROVENANCE_PATHS = [
  '_provenance/events.jsonl',
  '_provenance/maintenance.jsonl',
];

// Sidecar state a plan can change. Snapshots restore it on rollback. Kept apart
// from PROVENANCE_PATHS so the rollback guard fingerprint of earlier reports
// stays valid.
const SNAPSHOT_SIDECAR_PATHS = [...PROVENANCE_PATHS, '_config/project-aliases.json'];

export interface ReviewAuditPlanOptions {
  approve?: string[];
  reject?: string[];
  approveSafe?: boolean;
  /** Approve every pending action of these types (never manual actions). */
  approveTypes?: string[];
}

export interface AuditJournal {
  plan_hash: string;
  original_vault_fingerprint: string;
  current_vault_fingerprint: string;
  selected_action_ids: string[];
  completed_action_ids: string[];
  snapshot_path: string;
  status: 'applying' | 'failed' | 'complete' | 'rolled-back';
  started_at: string;
  updated_at: string;
  error?: string;
}

interface SnapshotManifest {
  schema_version: 1;
  plan_hash: string;
  vault_fingerprint: string;
  created_at: string;
  files: Array<{ path: string; sha256: string }>;
  provenance: Array<{ path: string; existed: boolean; sha256?: string }>;
}

export interface AuditApplyReport {
  schema_version: 1;
  plan_hash: string;
  plan_path: string;
  snapshot_path: string;
  original_vault_fingerprint: string;
  applied_vault_fingerprint: string;
  rollback_guard_fingerprint: string;
  selected_action_ids: string[];
  completed_action_ids: string[];
  started_at: string;
  completed_at: string;
  status: 'dry-run' | 'failed' | 'complete' | 'rolled-back';
  no_op: boolean;
  rolled_back_at?: string;
  retrieval_verification?: HistoricalRetrievalVerification;
  report_hash: string;
}

export interface ApplyAuditPlanOptions {
  actionIds?: string[];
  dryRun?: boolean;
  /** Test-only fault injection after a durable checkpoint. */
  failAfterActions?: number;
  rebuildAffected?: (vaultPath: string, memoryIds: string[]) => Promise<void>;
  verifyRetrieval?: (vaultPath: string) => Promise<HistoricalRetrievalVerification>;
}

export interface RollbackAuditOptions {
  rebuild?: typeof rebuildIndex;
}

export interface AuditMaintenanceStatus {
  reportCount: number;
  lastRun?: Pick<AuditApplyReport,
    'plan_hash' | 'status' | 'started_at' | 'completed_at' | 'completed_action_ids'
  >;
}

function migrationRoot(vaultPath: string): string {
  return join(vaultPath, MIGRATION_DIR);
}

function computeReportHash(report: Omit<AuditApplyReport, 'report_hash'> | AuditApplyReport): string {
  const { report_hash: _ignored, ...payload } = report as AuditApplyReport;
  return sha256(stableJson(payload));
}

function finalizeReport(report: Omit<AuditApplyReport, 'report_hash'>): AuditApplyReport {
  return { ...report, report_hash: computeReportHash(report) };
}

function validateReport(report: AuditApplyReport): AuditApplyReport {
  if (!report || report.schema_version !== 1 || computeReportHash(report) !== report.report_hash) {
    throw new Error('Apply report hash mismatch; the report may have been edited or corrupted.');
  }
  return report;
}

function journalPath(vaultPath: string, planHash: string): string {
  return join(migrationRoot(vaultPath), 'journals', `${planHash}.json`);
}

function reportPath(vaultPath: string, planHash: string): string {
  return join(migrationRoot(vaultPath), 'reports', `${planHash}.json`);
}

function snapshotPath(vaultPath: string, planHash: string): string {
  return join(migrationRoot(vaultPath), 'snapshots', planHash);
}

function safeVaultPath(vaultPath: string, relativePath: string): string {
  const root = resolve(vaultPath);
  const target = resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new Error(`Path escapes the vault: ${relativePath}`);
  }
  return target;
}

function safeChildPath(rootPath: string, relativePath: string): string {
  const root = resolve(rootPath);
  const target = resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new Error(`Path escapes its artifact directory: ${relativePath}`);
  }
  return target;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp-${process.pid}`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function writeBufferAtomic(path: string, value: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp-${process.pid}`;
  try {
    await writeFile(temporaryPath, value);
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Unable to read ${path}: ${(error as Error).message}`);
  }
}

async function waitForMemoryLocksToDrain(vaultPath: string): Promise<void> {
  const locksDir = join(vaultPath, '_locks');
  const started = Date.now();
  while (true) {
    let names: string[] = [];
    try {
      names = (await readdir(locksDir)).filter((name) => name.endsWith('.lock'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let active = 0;
    for (const name of names) {
      const path = join(locksDir, name);
      try {
        const details = await stat(path);
        let ownerPid = Number.NaN;
        try {
          ownerPid = Number.parseInt((await readFile(path, 'utf-8')).split('\n')[0], 10);
        } catch {
          // A newly created lock can be empty until its owner writes the PID.
        }
        const hasValidOwner = Number.isInteger(ownerPid) && ownerPid > 0;
        let ownerDead = false;
        if (hasValidOwner) {
          try {
            process.kill(ownerPid, 0);
          } catch (processError) {
            ownerDead = (processError as NodeJS.ErrnoException).code === 'ESRCH';
          }
        }
        if (ownerDead || (!hasValidOwner && Date.now() - details.mtimeMs > 30_000)) {
          await unlink(path).catch(() => {});
        } else {
          active++;
        }
      } catch {
        // A writer released the lock between listing and inspection.
      }
    }
    if (active === 0) return;
    if (Date.now() - started >= 5_000) {
      throw new Error('Timed out waiting for active memory writes before migration snapshot.');
    }
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 20));
  }
}

async function withMigrationLock<T>(vaultPath: string, operation: () => Promise<T>): Promise<T> {
  const path = join(migrationRoot(vaultPath), 'apply.lock');
  await mkdir(dirname(path), { recursive: true });
  const acquire = async () => {
    try {
      return await open(path, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let ownerPid = Number.NaN;
      let lockAgeMs = 0;
      try {
        ownerPid = Number.parseInt((await readFile(path, 'utf-8')).split('\n')[0], 10);
        lockAgeMs = Date.now() - (await stat(path)).mtimeMs;
      } catch {
        // A newly created lock can be empty until its owner writes the PID.
      }
      let ownerAlive = false;
      const hasValidOwner = Number.isInteger(ownerPid) && ownerPid > 0;
      if (hasValidOwner) {
        try {
          process.kill(ownerPid, 0);
          ownerAlive = true;
        } catch (processError) {
          ownerAlive = (processError as NodeJS.ErrnoException).code === 'EPERM';
        }
      }
      if (ownerAlive) throw new Error('Another audit apply or rollback operation is already running.');
      if (!hasValidOwner && lockAgeMs <= 30_000) {
        throw new Error('Another audit apply or rollback operation is already starting.');
      }
      await unlink(path).catch(() => {});
      return open(path, 'wx');
    }
  };
  const handle = await acquire();
  try {
    await handle.writeFile(`${process.pid}\n${new Date().toISOString()}\n`, 'utf-8');
    await waitForMemoryLocksToDrain(vaultPath);
    return await operation();
  } finally {
    await handle.close().catch(() => {});
    await unlink(path).catch(() => {});
  }
}

export async function reviewAuditPlan(
  planPath: string,
  options: ReviewAuditPlanOptions,
): Promise<AuditPlan> {
  const plan = await readAuditPlan(planPath);
  const approve = new Set(options.approve ?? []);
  const reject = new Set(options.reject ?? []);
  for (const id of approve) {
    if (reject.has(id)) throw new Error(`Action cannot be both approved and rejected: ${id}`);
  }
  const known = new Set(plan.actions.map((action) => action.action_id));
  for (const id of [...approve, ...reject]) {
    if (!known.has(id)) throw new Error(`Unknown audit action ID: ${id}`);
  }
  for (const action of plan.actions) {
    if (approve.has(action.action_id) && action.mutation.kind === 'manual') {
      throw new Error(
        `Action ${action.action_id} (${action.action_type}) needs a change you make by hand, so it cannot be approved. ${action.mutation.instructions}`,
      );
    }
  }
  const approveTypes = new Set(options.approveTypes ?? []);
  for (const type of approveTypes) {
    if (!(AUDIT_ACTION_TYPES as readonly string[]).includes(type)) throw new Error(`Unknown audit action type: ${type}`);
    if (type !== 'policy-migration') {
      throw new Error(`--approve-type supports only policy-migration. Review "${type}" actions by ID or step through them with audit review.`);
    }
  }
  if (!approve.size && !reject.size && !options.approveSafe && !approveTypes.size) {
    throw new Error('No review decisions were supplied.');
  }
  const actions = plan.actions.map((action) => ({
    ...action,
    decision: reject.has(action.action_id)
      ? 'rejected' as const
      : approve.has(action.action_id)
        || (options.approveSafe && isAutoApprovable(action))
        || (approveTypes.has(action.action_type) && action.decision === 'pending' && action.mutation.kind !== 'manual')
        ? 'approved' as const
        : action.decision,
  }));
  return rewriteAuditPlan(planPath, { ...plan, actions });
}

function selectActions(plan: AuditPlan, actionIds?: string[]): AuditAction[] {
  const approved = plan.actions.filter((action) => action.decision === 'approved');
  if (!actionIds?.length) return approved;
  const requested = new Set(actionIds);
  const known = new Set(plan.actions.map((action) => action.action_id));
  for (const id of requested) {
    if (!known.has(id)) throw new Error(`Unknown audit action ID: ${id}`);
  }
  const selected = approved.filter((action) => requested.has(action.action_id));
  if (selected.length !== requested.size) {
    const unapproved = [...requested].filter((id) => !selected.some((action) => action.action_id === id));
    throw new Error(`Actions must be approved before apply: ${unapproved.join(', ')}`);
  }
  return selected;
}

function validateActionSelection(selected: AuditAction[]): AuditAction[] {
  if (!selected.length) throw new Error('The plan has no approved actions to apply.');
  const selectedIds = new Set(selected.map((action) => action.action_id));
  for (const action of selected) {
    if (action.mutation.kind === 'manual') {
      throw new Error(`Action ${action.action_id} requires manual resolution and cannot be applied automatically.`);
    }
    const missing = action.depends_on.filter((id) => !selectedIds.has(id));
    if (missing.length) throw new Error(`Action ${action.action_id} is missing approved dependencies: ${missing.join(', ')}`);
  }
  return topologicallySortActions(selected);
}

function currentStates(vaultPath: string, memories: Memory[]): Map<string, AuditMemoryState[]> {
  const states = new Map<string, AuditMemoryState[]>();
  for (const memory of memories) {
    const group = states.get(memory.id) ?? [];
    group.push(memoryToAuditState(vaultPath, memory));
    states.set(memory.id, group);
  }
  return states;
}

function validateInitialStates(
  vaultPath: string,
  selected: AuditAction[],
  memories: Memory[],
): void {
  const states = currentStates(vaultPath, memories);
  const expectedById = new Map<string, AuditMemoryState | null>();
  for (const action of selected) {
    if (action.mutation.kind === 'alias-remove') {
      const current = readRawProjectAliases(vaultPath)[action.mutation.alias];
      if (current === undefined || (typeof current === 'string' ? current : '') !== action.mutation.target) {
        throw new Error(`Alias ${action.mutation.alias} changed after audit; generate a new plan.`);
      }
    }
    for (const [id, expected] of Object.entries(action.before)) {
      const existing = expectedById.get(id);
      if (existing !== undefined && stableJson(existing) !== stableJson(expected)) {
        throw new Error(`Plan contains conflicting before states for memory ${id}.`);
      }
      expectedById.set(id, expected);
    }
  }
  for (const [id, expected] of expectedById) {
    const actual = states.get(id) ?? [];
    if (expected === null) {
      if (actual.length) throw new Error(`Expected memory ${id} to be absent or unreadable.`);
      continue;
    }
    if (actual.length !== 1) throw new Error(`Expected exactly one current memory for ${id}, found ${actual.length}.`);
    if (stableJson(stableAuditState(actual[0])) !== stableJson(stableAuditState(expected))) {
      throw new Error(`Memory ${id} changed after audit; generate a new plan.`);
    }
  }
}

async function createSnapshot(
  vaultPath: string,
  plan: AuditPlan,
): Promise<{ path: string; manifest: SnapshotManifest }> {
  const path = snapshotPath(vaultPath, plan.plan_hash);
  const manifestPath = join(path, 'manifest.json');
  const existing = await readJson<SnapshotManifest>(manifestPath);
  if (existing) {
    if (existing.plan_hash !== plan.plan_hash || existing.vault_fingerprint !== plan.vault_fingerprint) {
      throw new Error('Existing snapshot does not match the audit plan.');
    }
    await readVerifiedSnapshot(path, existing);
    return { path, manifest: existing };
  }
  const fingerprint = await fingerprintVault(vaultPath);
  if (fingerprint.fingerprint !== plan.vault_fingerprint) {
    throw new Error('Vault changed after audit; generate a new plan before applying.');
  }
  const manifest: SnapshotManifest = {
    schema_version: 1,
    plan_hash: plan.plan_hash,
    vault_fingerprint: fingerprint.fingerprint,
    created_at: new Date().toISOString(),
    files: fingerprint.files,
    provenance: [],
  };
  for (const file of fingerprint.files) {
    const raw = await readFile(safeVaultPath(vaultPath, file.path));
    const destination = join(path, 'files', file.path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, raw);
  }
  for (const relativePath of SNAPSHOT_SIDECAR_PATHS) {
    const source = safeVaultPath(vaultPath, relativePath);
    const present = await exists(source);
    if (!present) {
      manifest.provenance.push({ path: relativePath, existed: false });
      continue;
    }
    const raw = await readFile(source);
    manifest.provenance.push({ path: relativePath, existed: true, sha256: sha256(raw) });
    const destination = join(path, 'files', relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, raw);
  }
  await writeJsonAtomic(manifestPath, manifest);
  await readVerifiedSnapshot(path, manifest);
  return { path, manifest };
}

async function readVerifiedSnapshot(
  snapshotDir: string,
  manifest: SnapshotManifest,
): Promise<Map<string, Buffer>> {
  const contents = new Map<string, Buffer>();
  const entries = [
    ...manifest.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
    ...manifest.provenance
      .filter((file): file is { path: string; existed: true; sha256: string } => file.existed && typeof file.sha256 === 'string')
      .map((file) => ({ path: file.path, sha256: file.sha256 })),
  ];
  for (const entry of entries) {
    if (contents.has(entry.path)) throw new Error(`Snapshot contains a duplicate path: ${entry.path}`);
    const source = safeChildPath(join(snapshotDir, 'files'), entry.path);
    const raw = await readFile(source);
    if (sha256(raw) !== entry.sha256) throw new Error(`Snapshot file failed checksum: ${entry.path}`);
    contents.set(entry.path, raw);
  }
  return contents;
}

async function applyMutation(action: AuditAction): Promise<void> {
  const mutation = action.mutation;
  if (mutation.kind === 'update') {
    const result = await updateMemory(mutation.id, mutation.patch, {
      evidenceRefs: action.evidence,
      observer: 'nexus:audit',
      ...(action.action_type === 'policy-migration' ? { source: POLICY_MIGRATION_SOURCE } : {}),
    });
    if (!result) throw new Error(`Memory not found: ${mutation.id}`);
    return;
  }
  if (mutation.kind === 'move') {
    if (action.action_type === 'project-id-migration') {
      const from = action.before[mutation.id]?.canonical_project_id;
      if (from && mutation.patch.canonical_project_id) {
        addProjectAlias(await getVaultPath(), from, mutation.patch.canonical_project_id);
      }
    }
    const result = await moveMemory(mutation.id, mutation.patch);
    if (!result) throw new Error(`Memory not found: ${mutation.id}`);
    return;
  }
  if (mutation.kind === 'alias-remove') {
    const vault = await getVaultPath();
    const current = readRawProjectAliases(vault)[mutation.alias];
    const currentTarget = typeof current === 'string' ? current : '';
    if (current === undefined || currentTarget !== mutation.target) {
      throw new Error(`Alias ${mutation.alias} changed after audit; generate a new plan.`);
    }
    removeProjectAlias(vault, mutation.alias);
    return;
  }
  if (mutation.kind === 'supersede') {
    const result = await supersedeMemory(mutation.predecessor_id, mutation.successor_id, {
      evidenceRefs: mutation.evidence_refs,
    });
    if (!result) throw new Error('One or both supersession memories were not found.');
    return;
  }
  if (mutation.kind === 'delete') {
    if (!await deleteMemory(mutation.id)) throw new Error(`Memory not found: ${mutation.id}`);
    return;
  }
  if (mutation.kind === 'repair') {
    const result = await repairMemoryMetadata(mutation.id, mutation.patch);
    if (!result) throw new Error(`Memory not found: ${mutation.id}`);
    return;
  }
  throw new Error(`Action ${action.action_id} requires manual resolution.`);
}

async function rebuildAffectedEmbeddings(vaultPath: string, memoryIds: string[]): Promise<void> {
  invalidateCache();
  const memories = await readAllMemories(vaultPath);
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  for (const id of [...new Set(memoryIds)].sort()) {
    const memory = byId.get(id);
    if (!memory || memory.status !== 'active') {
      await removeEmbedding(vaultPath, id);
      continue;
    }
    await upsertMemoryEmbeddings(vaultPath, memory);
  }
}

async function rollbackGuardFingerprint(vaultPath: string): Promise<string> {
  const memoryFiles = await fingerprintVault(vaultPath);
  const provenance: Array<{ path: string; sha256: string | null }> = [];
  for (const path of PROVENANCE_PATHS) {
    const absolute = safeVaultPath(vaultPath, path);
    provenance.push({ path, sha256: await exists(absolute) ? sha256(await readFile(absolute)) : null });
  }
  return sha256(stableJson({ memories: memoryFiles.files, provenance }));
}

function sameIds(left: string[], right: string[]): boolean {
  return stableJson([...left].sort()) === stableJson([...right].sort());
}

export async function applyAuditPlan(
  planPath: string,
  vaultPath: string,
  options: ApplyAuditPlanOptions = {},
): Promise<AuditApplyReport> {
  const configuredVault = resolve(await getVaultPath());
  if (resolve(vaultPath) !== configuredVault) {
    throw new Error(`Apply vault ${resolve(vaultPath)} does not match configured vault ${configuredVault}.`);
  }
  const plan = await readAuditPlan(planPath);
  if (computePlanHash(plan) !== plan.plan_hash) throw new Error('Audit plan hash mismatch.');
  const selected = validateActionSelection(selectActions(plan, options.actionIds));
  const selectedIds = selected.map((action) => action.action_id);
  const startedAt = new Date().toISOString();

  const currentFingerprint = await fingerprintVault(vaultPath);
  const existingJournal = await readJson<AuditJournal>(journalPath(vaultPath, plan.plan_hash));
  if (existingJournal?.status === 'complete') {
    if (!sameIds(existingJournal.selected_action_ids, selectedIds)) {
      throw new Error('This completed plan was applied with a different action selection.');
    }
    if (existingJournal.current_vault_fingerprint !== currentFingerprint.fingerprint) {
      throw new Error('Vault changed after the completed apply; refusing to report a no-op.');
    }
    const report = await readJson<AuditApplyReport>(reportPath(vaultPath, plan.plan_hash));
    if (!report) throw new Error('Completed journal is missing its apply report.');
    validateReport(report);
    return finalizeReport({ ...report, no_op: true });
  }

  if (options.dryRun) {
    if (currentFingerprint.fingerprint !== plan.vault_fingerprint) {
      throw new Error('Vault changed after audit; generate a new plan before applying.');
    }
    invalidateCache();
    validateInitialStates(vaultPath, selected, await readAllMemories(vaultPath));
    return finalizeReport({
      schema_version: 1,
      plan_hash: plan.plan_hash,
      plan_path: resolve(planPath),
      snapshot_path: snapshotPath(vaultPath, plan.plan_hash),
      original_vault_fingerprint: plan.vault_fingerprint,
      applied_vault_fingerprint: plan.vault_fingerprint,
      rollback_guard_fingerprint: '',
      selected_action_ids: selectedIds,
      completed_action_ids: [],
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      status: 'dry-run',
      no_op: false,
    });
  }

  return withMigrationLock(vaultPath, async () => {
    let journal = await readJson<AuditJournal>(journalPath(vaultPath, plan.plan_hash));
    if (journal && !['applying', 'failed'].includes(journal.status)) {
      throw new Error(`Cannot resume audit journal in status ${journal.status}.`);
    }
    if (journal) {
      if (!sameIds(journal.selected_action_ids, selectedIds)) {
        throw new Error('Resume must use the same approved action selection.');
      }
      const fingerprint = await fingerprintVault(vaultPath);
      if (fingerprint.fingerprint !== journal.current_vault_fingerprint) {
        throw new Error('Vault changed since the last apply checkpoint; roll back or generate a new plan.');
      }
    } else {
      const fingerprint = await fingerprintVault(vaultPath);
      if (fingerprint.fingerprint !== plan.vault_fingerprint) {
        throw new Error('Vault changed after audit; generate a new plan before applying.');
      }
      invalidateCache();
      validateInitialStates(vaultPath, selected, await readAllMemories(vaultPath));
      const snapshot = await createSnapshot(vaultPath, plan);
      journal = {
        plan_hash: plan.plan_hash,
        original_vault_fingerprint: plan.vault_fingerprint,
        current_vault_fingerprint: plan.vault_fingerprint,
        selected_action_ids: selectedIds,
        completed_action_ids: [],
        snapshot_path: snapshot.path,
        status: 'applying',
        started_at: startedAt,
        updated_at: startedAt,
      };
      await writeJsonAtomic(journalPath(vaultPath, plan.plan_hash), journal);
    }

    const completed = new Set(journal.completed_action_ids);
    try {
      for (const action of selected) {
        if (completed.has(action.action_id)) continue;
        await applyMutation(action);
        invalidateCache();
        const checkpoint = await fingerprintVault(vaultPath);
        completed.add(action.action_id);
        journal = {
          ...journal,
          current_vault_fingerprint: checkpoint.fingerprint,
          completed_action_ids: [...completed],
          status: 'applying',
          updated_at: new Date().toISOString(),
        };
        delete journal.error;
        await writeJsonAtomic(journalPath(vaultPath, plan.plan_hash), journal);
        if (options.failAfterActions !== undefined && completed.size >= options.failAfterActions) {
          throw new Error(`Induced audit apply failure after ${completed.size} actions.`);
        }
      }

      const affectedIds = selected.flatMap((action) => action.memory_ids);
      await (options.rebuildAffected ?? rebuildAffectedEmbeddings)(vaultPath, affectedIds);
      const retrievalVerification = await (
        options.verifyRetrieval ?? verifyHistoricalRetrieval
      )(vaultPath);
      const appliedFingerprint = await fingerprintVault(vaultPath);
      // Yield once so fire-and-forget provenance appends initiated by legacy
      // mutation functions settle before the rollback guard is recorded.
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      const rollbackGuard = await rollbackGuardFingerprint(vaultPath);
      const completedAt = new Date().toISOString();
      journal = {
        ...journal,
        current_vault_fingerprint: appliedFingerprint.fingerprint,
        completed_action_ids: selectedIds,
        status: 'complete',
        updated_at: completedAt,
      };
      await writeJsonAtomic(journalPath(vaultPath, plan.plan_hash), journal);
      const report = finalizeReport({
        schema_version: 1,
        plan_hash: plan.plan_hash,
        plan_path: resolve(planPath),
        snapshot_path: journal.snapshot_path,
        original_vault_fingerprint: plan.vault_fingerprint,
        applied_vault_fingerprint: appliedFingerprint.fingerprint,
        rollback_guard_fingerprint: rollbackGuard,
        selected_action_ids: selectedIds,
        completed_action_ids: selectedIds,
        started_at: journal.started_at,
        completed_at: completedAt,
        status: 'complete',
        no_op: false,
        retrieval_verification: retrievalVerification,
      });
      await writeJsonAtomic(reportPath(vaultPath, plan.plan_hash), report);
      return report;
    } catch (error) {
      const checkpoint = await fingerprintVault(vaultPath);
      await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
      const rollbackGuard = await rollbackGuardFingerprint(vaultPath);
      const failedAt = new Date().toISOString();
      journal = {
        ...journal,
        current_vault_fingerprint: checkpoint.fingerprint,
        completed_action_ids: [...completed],
        status: 'failed',
        updated_at: failedAt,
        error: (error as Error).message,
      };
      await writeJsonAtomic(journalPath(vaultPath, plan.plan_hash), journal);
      const failedReport = finalizeReport({
        schema_version: 1,
        plan_hash: plan.plan_hash,
        plan_path: resolve(planPath),
        snapshot_path: journal.snapshot_path,
        original_vault_fingerprint: plan.vault_fingerprint,
        applied_vault_fingerprint: checkpoint.fingerprint,
        rollback_guard_fingerprint: rollbackGuard,
        selected_action_ids: selectedIds,
        completed_action_ids: [...completed],
        started_at: journal.started_at,
        completed_at: failedAt,
        status: 'failed',
        no_op: false,
      });
      const failedReportPath = reportPath(vaultPath, plan.plan_hash);
      await writeJsonAtomic(failedReportPath, failedReport);
      throw new Error(`${(error as Error).message} Resume with the same plan, or roll back using ${failedReportPath}.`);
    }
  });
}

async function restoreSnapshot(vaultPath: string, snapshotDir: string, manifest: SnapshotManifest): Promise<void> {
  // Verify every byte before changing the vault. A corrupt snapshot must fail
  // while the current vault is still intact.
  const contents = await readVerifiedSnapshot(snapshotDir, manifest);
  const expectedMemoryPaths = new Set(manifest.files.map((file) => file.path));
  for (const file of manifest.files) {
    const destination = safeVaultPath(vaultPath, file.path);
    await writeBufferAtomic(destination, contents.get(file.path)!);
  }
  // Remove only canonical memories created by the migration, and only after
  // all original files have been restored atomically.
  const currentFiles = await listCanonicalMemoryFiles(vaultPath);
  for (const file of currentFiles) {
    const relativePath = relative(vaultPath, file).split(sep).join('/');
    if (!expectedMemoryPaths.has(relativePath)) await unlink(file);
  }
  for (const file of manifest.provenance) {
    const destination = safeVaultPath(vaultPath, file.path);
    if (!file.existed) {
      await unlink(destination).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
      continue;
    }
    await writeBufferAtomic(destination, contents.get(file.path)!);
  }
}

export async function rollbackAuditApply(
  applyReportPath: string,
  vaultPath: string,
  options: RollbackAuditOptions = {},
): Promise<AuditApplyReport> {
  const configuredVault = resolve(await getVaultPath());
  if (resolve(vaultPath) !== configuredVault) {
    throw new Error(`Rollback vault ${resolve(vaultPath)} does not match configured vault ${configuredVault}.`);
  }
  return withMigrationLock(vaultPath, async () => {
    const report = await readJson<AuditApplyReport>(applyReportPath);
    if (!report) throw new Error(`Apply report not found: ${applyReportPath}`);
    validateReport(report);
    if (report.status === 'rolled-back') return finalizeReport({ ...report, no_op: true });
    if (report.status !== 'complete' && report.status !== 'failed') {
      throw new Error('Only a completed or failed apply report can be rolled back.');
    }
    const current = await fingerprintVault(vaultPath);
    if (current.fingerprint !== report.applied_vault_fingerprint) {
      throw new Error('Vault changed after apply; refusing to overwrite newer memory changes.');
    }
    if (await rollbackGuardFingerprint(vaultPath) !== report.rollback_guard_fingerprint) {
      throw new Error('Vault provenance changed after apply; refusing an unsafe rollback.');
    }
    const expectedSnapshotPath = snapshotPath(vaultPath, report.plan_hash);
    if (resolve(report.snapshot_path) !== resolve(expectedSnapshotPath)) {
      throw new Error('Apply report references an unexpected snapshot path.');
    }
    const manifest = await readJson<SnapshotManifest>(join(expectedSnapshotPath, 'manifest.json'));
    if (!manifest || manifest.plan_hash !== report.plan_hash) throw new Error('Snapshot manifest is missing or does not match the report.');
    await restoreSnapshot(vaultPath, report.snapshot_path, manifest);
    invalidateCache();
    const memories = await readAllMemories(vaultPath);
    await (options.rebuild ?? rebuildIndex)(vaultPath, memories);
    const restored = await fingerprintVault(vaultPath);
    if (restored.fingerprint !== report.original_vault_fingerprint) {
      throw new Error('Rollback completed but the restored vault fingerprint does not match the snapshot.');
    }
    const rolledBackAt = new Date().toISOString();
    const updated = finalizeReport({
      ...report,
      status: 'rolled-back',
      no_op: false,
      rolled_back_at: rolledBackAt,
    });
    await writeJsonAtomic(applyReportPath, updated);
    const journal = await readJson<AuditJournal>(journalPath(vaultPath, report.plan_hash));
    if (journal) {
      await writeJsonAtomic(journalPath(vaultPath, report.plan_hash), {
        ...journal,
        status: 'rolled-back',
        current_vault_fingerprint: restored.fingerprint,
        updated_at: rolledBackAt,
      } satisfies AuditJournal);
    }
    return updated;
  });
}

export function auditArtifactPaths(vaultPath: string, planHash: string): {
  journal: string;
  report: string;
  snapshot: string;
} {
  return {
    journal: journalPath(vaultPath, planHash),
    report: reportPath(vaultPath, planHash),
    snapshot: snapshotPath(vaultPath, planHash),
  };
}

/** Read the latest valid apply report for operational status output. */
export async function getAuditMaintenanceStatus(vaultPath: string): Promise<AuditMaintenanceStatus> {
  const reportsDir = join(migrationRoot(vaultPath), 'reports');
  let files: string[];
  try {
    files = (await readdir(reportsDir)).filter((file) => file.endsWith('.json'));
  } catch {
    return { reportCount: 0 };
  }
  const reports: AuditApplyReport[] = [];
  for (const file of files) {
    try {
      const report = await readJson<AuditApplyReport>(join(reportsDir, file));
      if (report) reports.push(validateReport(report));
    } catch {
      // Ignore malformed or tampered reports in status; apply/rollback remain strict.
    }
  }
  reports.sort((left, right) => right.completed_at.localeCompare(left.completed_at));
  const latest = reports[0];
  return {
    reportCount: reports.length,
    ...(latest ? {
      lastRun: {
        plan_hash: latest.plan_hash,
        status: latest.status,
        started_at: latest.started_at,
        completed_at: latest.completed_at,
        completed_action_ids: latest.completed_action_ids,
      },
    } : {}),
  };
}
