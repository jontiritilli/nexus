import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import matter from 'gray-matter';
import {
  listCanonicalMemoryFiles,
  type Memory,
  type MemoryMovePatch,
  type MemoryRepairPatch,
  type MemoryType,
  type MemoryUpdatePatch,
  type Tier,
} from './vault.js';
import {
  LEGACY_NEVER,
  MEMORY_INJECTION_POLICIES,
  MEMORY_SCHEMA_VERSION,
  cleanCitations,
  MEMORY_SENSITIVITIES,
  MEMORY_STATUSES,
} from './memory-schema.js';
import type {
  MemoryCitation,
  MemoryInjectionPolicy,
  MemorySensitivity,
  MemoryStatus,
} from './memory-schema.js';
import { PACKAGE_VERSION } from './version.js';

export const AUDIT_PLAN_SCHEMA_VERSION = 1;
export const AUDIT_TOOL_VERSION = PACKAGE_VERSION;

export const AUDIT_ACTION_TYPES = [
  'duplicate-id',
  'exact-duplicate',
  'semantic-duplicate',
  'empty-memory',
  'malformed-memory',
  'schema-upgrade',
  'scope-normalization',
  'project-id-migration',
  'alias-stale',
  'tag-normalization',
  'prose-supersession',
  'stale-memory',
  'compound-memory',
  'missing-summary',
  'long-memory',
  'sensitive-content',
  'citation-backfill',
  'citation-invalid',
  'validation-backfill',
  'derivation-orphan',
  'policy-migration',
] as const;

export type AuditActionType = (typeof AUDIT_ACTION_TYPES)[number];

// Plans may record the retired `never` value in before state, so state carries it.
export type AuditInjectionPolicy = MemoryInjectionPolicy | typeof LEGACY_NEVER;

/** Provenance source and evidence tag for the N4 injection policy backfill. */
export const POLICY_MIGRATION_SOURCE = 'backfill:N4' as const;

/** Action types that only a person may approve, never `audit run`, dream, or approve-safe. */
const REVIEW_ONLY_ACTION_TYPES: readonly AuditActionType[] = ['policy-migration'];

/** True when automation may approve this action without a person looking at it. */
export function isAutoApprovable(action: Pick<AuditAction, 'action_type' | 'review_required' | 'risk'>): boolean {
  return !action.review_required
    && action.risk === 'low'
    && !REVIEW_ONLY_ACTION_TYPES.includes(action.action_type);
}

// Access and decay bookkeeping that retrieval hooks and maintenance rewrite on
// ordinary use. Change detection ignores these so a plan survives normal
// sessions between review and apply; snapshots still checksum raw bytes.
export const VOLATILE_MEMORY_FIELDS = [
  'last_accessed',
  'access_count',
  'last_decayed',
  'weight',
  'last_validated',
] as const;

export type VolatileMemoryField = (typeof VOLATILE_MEMORY_FIELDS)[number];
export type AuditRisk = 'low' | 'medium' | 'high';
export type AuditDecision = 'pending' | 'approved' | 'rejected';
export type AuditActionSource = 'deterministic' | 'semantic' | 'llm';

/** A portable, reviewable memory representation. Absolute paths never enter a plan. */
export interface AuditMemoryState {
  id: string;
  file_path: string;
  schema_version: number;
  type: MemoryType;
  tier: Tier;
  project: string;
  canonical_project_id: string;
  tags: string[];
  content_sha256: string;
  content_length: number;
  summary: string;
  status: MemoryStatus;
  supersedes: string[];
  observed_at: string;
  valid_from?: string;
  expires_at?: string;
  evidence_refs: string[];
  citations?: MemoryCitation[];
  last_validated?: string;
  sensitivity: MemorySensitivity;
  injection_policy: AuditInjectionPolicy;
  weight: number;
  confidence: number;
  created: string;
  last_accessed: string;
  last_decayed: string;
  access_count: number;
}

export type AuditMutation =
  | { kind: 'update'; id: string; patch: MemoryUpdatePatch }
  | { kind: 'move'; id: string; patch: MemoryMovePatch }
  | {
      kind: 'supersede';
      predecessor_id: string;
      successor_id: string;
      evidence_refs?: string[];
    }
  | { kind: 'delete'; id: string }
  | { kind: 'repair'; id: string; patch: MemoryRepairPatch }
  // Vault-level sidecar change with no memory involved: drop one project alias.
  | { kind: 'alias-remove'; alias: string; target: string }
  | { kind: 'manual'; instructions: string };

export interface AuditAction {
  action_id: string;
  action_type: AuditActionType;
  memory_ids: string[];
  before: Record<string, AuditMemoryState | null>;
  after: Record<string, AuditMemoryState | null>;
  confidence: number;
  evidence: string[];
  explanation: string;
  depends_on: string[];
  risk: AuditRisk;
  review_required: boolean;
  source: AuditActionSource;
  decision: AuditDecision;
  mutation: AuditMutation;
}

export interface AuditPlan {
  schema_version: number;
  vault_fingerprint: string;
  generated_at: string;
  tool: {
    name: 'nexus';
    version: string;
    build: string;
  };
  plan_hash: string;
  actions: AuditAction[];
}

export interface VaultFingerprint {
  fingerprint: string;
  files: Array<{ path: string; sha256: string }>;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) output[key] = canonicalize(child);
    }
    return output;
  }
  return value;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function computeActionId(
  action: Omit<AuditAction, 'action_id' | 'decision'>,
): string {
  return `audit-${sha256(stableJson(action)).slice(0, 16)}`;
}

export function computePlanHash(plan: Omit<AuditPlan, 'plan_hash'> | AuditPlan): string {
  const { plan_hash: _ignored, ...payload } = plan as AuditPlan;
  return sha256(stableJson(payload));
}

export function finalizePlan(plan: Omit<AuditPlan, 'plan_hash'>): AuditPlan {
  const finalized = { ...plan, plan_hash: '' };
  finalized.plan_hash = computePlanHash(finalized);
  return finalized;
}

export function memoryToAuditState(
  vaultPath: string,
  memory: Memory,
): AuditMemoryState {
  return {
    id: memory.id,
    file_path: relative(vaultPath, memory.filePath).split(sep).join('/'),
    schema_version: memory.schema_version,
    type: memory.type,
    tier: memory.tier,
    project: memory.project,
    canonical_project_id: memory.canonical_project_id,
    tags: [...memory.tags],
    content_sha256: sha256(memory.content),
    content_length: memory.content.length,
    summary: memory.summary,
    status: memory.status,
    supersedes: [...memory.supersedes],
    observed_at: memory.observed_at,
    ...(memory.valid_from ? { valid_from: memory.valid_from } : {}),
    ...(memory.expires_at ? { expires_at: memory.expires_at } : {}),
    evidence_refs: [...memory.evidence_refs],
    ...(memory.citations?.length ? { citations: memory.citations.map((citation) => ({ ...citation })) } : {}),
    ...(memory.last_validated ? { last_validated: memory.last_validated } : {}),
    sensitivity: memory.sensitivity,
    injection_policy: memory.injection_policy,
    weight: memory.weight,
    confidence: memory.confidence,
    created: memory.created,
    last_accessed: memory.last_accessed,
    last_decayed: memory.last_decayed,
    access_count: memory.access_count,
  };
}

export function patchAuditState(
  state: AuditMemoryState,
  patch: MemoryUpdatePatch,
): AuditMemoryState {
  const { content, derived_from: _derivedFrom, ...portablePatch } = patch;
  const next = { ...state, ...portablePatch } as AuditMemoryState;
  if (patch.tags) next.tags = [...patch.tags];
  if (patch.evidence_refs) next.evidence_refs = [...patch.evidence_refs];
  if (patch.citations) {
    const citations = cleanCitations(patch.citations);
    if (citations.length) next.citations = citations;
    else delete next.citations;
  }
  if (content !== undefined) {
    next.content_sha256 = sha256(content.trim());
    next.content_length = content.trim().length;
  }
  if (patch.valid_from === '') delete next.valid_from;
  if (patch.expires_at === '') delete next.expires_at;
  return next;
}

export async function fingerprintVault(vaultPath: string): Promise<VaultFingerprint> {
  const root = resolve(vaultPath);
  const files = (await listCanonicalMemoryFiles(root)).sort();
  const records: VaultFingerprint['files'] = [];
  const stableRecords: VaultFingerprint['files'] = [];
  for (const file of files) {
    const path = relative(root, file).split(sep).join('/');
    if (!path || path.startsWith('../') || path === '..') {
      throw new Error(`Memory path escapes the vault: ${file}`);
    }
    const raw = await readFile(file);
    records.push({ path, sha256: sha256(raw) });
    stableRecords.push({ path, sha256: stableMemoryFileHash(raw) });
  }
  return { fingerprint: sha256(stableJson(stableRecords)), files: records };
}

export function stableAuditState(
  state: AuditMemoryState,
): Omit<AuditMemoryState, VolatileMemoryField> {
  const stable: Partial<AuditMemoryState> = { ...state };
  for (const field of VOLATILE_MEMORY_FIELDS) delete stable[field];
  // Normal reads fold the legacy policy into on_request, so a plan that recorded
  // the raw value must still match the live state.
  if (stable.injection_policy === LEGACY_NEVER) stable.injection_policy = 'on_request';
  return stable as Omit<AuditMemoryState, VolatileMemoryField>;
}

function stableMemoryFileHash(raw: Buffer): string {
  let parsed: matter.GrayMatterFile<string>;
  try {
    // Passing options bypasses gray-matter's input-keyed cache, whose shared
    // data objects other vault code mutates in place.
    parsed = matter(raw.toString('utf-8'), {});
  } catch {
    // Unparseable files have no frontmatter to normalize; any byte change counts.
    return sha256(raw);
  }
  // Round-trip through JSON so YAML dates hash by value.
  const data = JSON.parse(JSON.stringify(parsed.data)) as Record<string, unknown>;
  for (const field of VOLATILE_MEMORY_FIELDS) delete data[field];
  return sha256(stableJson({ data, content: parsed.content }));
}

function assertObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string.`);
}

function assertStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${label} must be a string array.`);
  }
}

function assertTimestamp(value: unknown, label: string, allowEmpty = false): void {
  if (typeof value !== 'string' || (!allowEmpty && !value) || (value && !Number.isFinite(Date.parse(value)))) {
    throw new Error(`${label} must be a valid timestamp${allowEmpty ? ' or empty' : ''}.`);
  }
}

function assertUnitNumber(value: unknown, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be a finite number from 0 to 1.`);
  }
}

function assertKnownKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`${label} has unknown fields: ${unknown.join(', ')}`);
}

function validateMutation(action: AuditAction): void {
  const mutation = action.mutation as unknown as Record<string, unknown>;
  const label = `Action ${action.action_id} mutation`;
  if (mutation.kind === 'update') {
    assertKnownKeys(mutation, ['kind', 'id', 'patch'], label);
    assertString(mutation.id, `${label} id`);
    assertObject(mutation.patch, `${label} patch`);
    const patch = mutation.patch;
    assertKnownKeys(patch, [
      'content', 'tags', 'weight', 'confidence', 'derived_from', 'summary', 'status',
      'observed_at', 'valid_from', 'expires_at', 'evidence_refs', 'citations', 'last_validated',
      'sensitivity', 'injection_policy',
    ], `${label} patch`);
    if (patch.citations !== undefined && (
      !Array.isArray(patch.citations) || cleanCitations(patch.citations).length !== patch.citations.length
    )) {
      throw new Error(`${label} patch.citations must be well-formed citations.`);
    }
    for (const field of ['content', 'summary'] as const) {
      if (patch[field] !== undefined) assertString(patch[field], `${label} patch.${field}`);
    }
    for (const field of ['tags', 'derived_from', 'evidence_refs'] as const) {
      if (patch[field] !== undefined) assertStringArray(patch[field], `${label} patch.${field}`);
    }
    for (const field of ['weight', 'confidence'] as const) {
      if (patch[field] !== undefined) assertUnitNumber(patch[field], `${label} patch.${field}`);
    }
    if (patch.status !== undefined && (!MEMORY_STATUSES.includes(patch.status as MemoryStatus) || patch.status === 'superseded')) {
      throw new Error(`${label} patch.status is invalid; supersession requires its dedicated mutation.`);
    }
    for (const field of ['observed_at', 'valid_from', 'expires_at', 'last_validated'] as const) {
      if (patch[field] !== undefined) {
        assertTimestamp(patch[field], `${label} patch.${field}`, field === 'valid_from' || field === 'expires_at');
      }
    }
    if (patch.sensitivity !== undefined && !MEMORY_SENSITIVITIES.includes(patch.sensitivity as MemorySensitivity)) {
      throw new Error(`${label} patch.sensitivity is invalid.`);
    }
    if (patch.injection_policy !== undefined && !MEMORY_INJECTION_POLICIES.includes(patch.injection_policy as MemoryInjectionPolicy)) {
      throw new Error(`${label} patch.injection_policy is invalid.`);
    }
    return;
  }
  if (mutation.kind === 'move') {
    assertKnownKeys(mutation, ['kind', 'id', 'patch'], label);
    assertString(mutation.id, `${label} id`);
    assertObject(mutation.patch, `${label} patch`);
    assertKnownKeys(mutation.patch, ['type', 'tier', 'project', 'canonical_project_id'], `${label} patch`);
    if (mutation.patch.type !== undefined && !['preference', 'pattern', 'context', 'style', 'decision'].includes(mutation.patch.type as string)) {
      throw new Error(`${label} patch.type is invalid.`);
    }
    if (mutation.patch.tier !== undefined && !['global', 'project'].includes(mutation.patch.tier as string)) {
      throw new Error(`${label} patch.tier is invalid.`);
    }
    for (const field of ['project', 'canonical_project_id'] as const) {
      if (mutation.patch[field] !== undefined) assertString(mutation.patch[field], `${label} patch.${field}`);
    }
    return;
  }
  if (mutation.kind === 'supersede') {
    assertKnownKeys(mutation, ['kind', 'predecessor_id', 'successor_id', 'evidence_refs'], label);
    assertString(mutation.predecessor_id, `${label} predecessor_id`);
    assertString(mutation.successor_id, `${label} successor_id`);
    if (!mutation.predecessor_id || mutation.predecessor_id === mutation.successor_id) {
      throw new Error(`${label} must name two different memories.`);
    }
    if (mutation.evidence_refs !== undefined) assertStringArray(mutation.evidence_refs, `${label} evidence_refs`);
    return;
  }
  if (mutation.kind === 'delete') {
    assertKnownKeys(mutation, ['kind', 'id'], label);
    assertString(mutation.id, `${label} id`);
    return;
  }
  if (mutation.kind === 'repair') {
    assertKnownKeys(mutation, ['kind', 'id', 'patch'], label);
    assertString(mutation.id, `${label} id`);
    assertObject(mutation.patch, `${label} patch`);
    const patch = mutation.patch;
    const required = [
      'id', 'type', 'tier', 'project', 'canonical_project_id', 'tags', 'created',
      'last_accessed', 'last_decayed', 'access_count', 'confidence', 'weight',
      'schema_version', 'summary', 'status', 'supersedes', 'observed_at',
      'evidence_refs', 'sensitivity', 'injection_policy',
    ] as const;
    assertKnownKeys(patch, [...required, 'valid_from', 'expires_at'], `${label} patch`);
    for (const field of required) {
      if (patch[field] === undefined) throw new Error(`${label} patch.${field} is required.`);
    }
    assertString(patch.id, `${label} patch.id`);
    if (patch.id !== mutation.id) throw new Error(`${label} cannot change a memory ID.`);
    if (!['preference', 'pattern', 'context', 'style', 'decision'].includes(patch.type as string)) throw new Error(`${label} patch.type is invalid.`);
    if (!['global', 'project'].includes(patch.tier as string)) throw new Error(`${label} patch.tier is invalid.`);
    for (const field of ['project', 'canonical_project_id', 'summary'] as const) assertString(patch[field], `${label} patch.${field}`);
    for (const field of ['tags', 'supersedes', 'evidence_refs'] as const) assertStringArray(patch[field], `${label} patch.${field}`);
    for (const field of ['created', 'last_accessed', 'last_decayed', 'observed_at'] as const) assertTimestamp(patch[field], `${label} patch.${field}`);
    for (const field of ['valid_from', 'expires_at'] as const) {
      if (patch[field] !== undefined) assertTimestamp(patch[field], `${label} patch.${field}`, true);
    }
    if (typeof patch.access_count !== 'number' || !Number.isInteger(patch.access_count) || patch.access_count < 0) throw new Error(`${label} patch.access_count is invalid.`);
    assertUnitNumber(patch.confidence, `${label} patch.confidence`);
    assertUnitNumber(patch.weight, `${label} patch.weight`);
    if (patch.schema_version !== MEMORY_SCHEMA_VERSION) throw new Error(`${label} patch.schema_version is invalid.`);
    if (!MEMORY_STATUSES.includes(patch.status as MemoryStatus)) throw new Error(`${label} patch.status is invalid.`);
    if (!MEMORY_SENSITIVITIES.includes(patch.sensitivity as MemorySensitivity)) throw new Error(`${label} patch.sensitivity is invalid.`);
    if (!MEMORY_INJECTION_POLICIES.includes(patch.injection_policy as MemoryInjectionPolicy)) throw new Error(`${label} patch.injection_policy is invalid.`);
    return;
  }
  if (mutation.kind === 'alias-remove') {
    assertKnownKeys(mutation, ['kind', 'alias', 'target'], label);
    assertString(mutation.alias, `${label} alias`);
    assertString(mutation.target, `${label} target`);
    if (action.action_type !== 'alias-stale') throw new Error(`${label} alias-remove is only valid for alias-stale actions.`);
    if (!mutation.alias) throw new Error(`${label} alias cannot be empty.`);
    return;
  }
  if (mutation.kind === 'manual') {
    assertKnownKeys(mutation, ['kind', 'instructions'], label);
    assertString(mutation.instructions, `${label} instructions`);
    if (!mutation.instructions.trim()) throw new Error(`${label} instructions cannot be empty.`);
    return;
  }
  throw new Error(`${label} has an invalid kind.`);
}

function validatePolicyMigration(action: AuditAction): void {
  const mutation = action.mutation;
  if (
    mutation.kind !== 'update'
    || stableJson(mutation.patch) !== stableJson({ injection_policy: 'on_request' })
  ) {
    throw new Error(`Action ${action.action_id} policy-migration may only set injection_policy to on_request.`);
  }
  if (action.review_required !== true) {
    throw new Error(`Action ${action.action_id} policy-migration must require human review.`);
  }
}

/** Validate structure, dependencies, review safety, and artifact integrity. */
export function validateAuditPlan(value: unknown): AuditPlan {
  assertObject(value, 'Audit plan');
  if (value.schema_version !== AUDIT_PLAN_SCHEMA_VERSION) {
    throw new Error(`Unsupported audit plan schema: ${String(value.schema_version)}`);
  }
  if (typeof value.vault_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.vault_fingerprint)) {
    throw new Error('Audit plan has an invalid vault fingerprint.');
  }
  if (typeof value.generated_at !== 'string' || !Number.isFinite(Date.parse(value.generated_at))) {
    throw new Error('Audit plan has an invalid generation time.');
  }
  assertObject(value.tool, 'Audit plan tool');
  if (value.tool.name !== 'nexus' || typeof value.tool.version !== 'string' || typeof value.tool.build !== 'string') {
    throw new Error('Audit plan has invalid tool metadata.');
  }
  if (!Array.isArray(value.actions)) throw new Error('Audit plan actions must be an array.');
  if (typeof value.plan_hash !== 'string' || computePlanHash(value as unknown as AuditPlan) !== value.plan_hash) {
    throw new Error('Audit plan hash mismatch; the file may have been edited or corrupted.');
  }

  const actions = value.actions as unknown as AuditAction[];
  const ids = new Set<string>();
  for (const action of actions) {
    assertObject(action, 'Audit action');
    if (typeof action.action_id !== 'string' || !action.action_id) throw new Error('Audit action is missing an ID.');
    const { action_id: _actionId, decision: _decision, ...actionPayload } = action;
    if (computeActionId(actionPayload) !== action.action_id) {
      throw new Error(`Audit action ID mismatch: ${action.action_id}`);
    }
    if (ids.has(action.action_id)) throw new Error(`Duplicate audit action ID: ${action.action_id}`);
    ids.add(action.action_id);
    if (!AUDIT_ACTION_TYPES.includes(action.action_type)) throw new Error(`Invalid action type: ${String(action.action_type)}`);
    // Alias removals touch a vault sidecar, not a memory, so they carry no memory IDs.
    const allowsNoMemories = (action.mutation as { kind?: unknown } | undefined)?.kind === 'alias-remove';
    if (!Array.isArray(action.memory_ids) || (action.memory_ids.length === 0 && !allowsNoMemories) || action.memory_ids.some((id) => typeof id !== 'string' || !id)) {
      throw new Error(`Action ${action.action_id} has invalid memory IDs.`);
    }
    if (typeof action.confidence !== 'number' || !Number.isFinite(action.confidence) || action.confidence < 0 || action.confidence > 1) {
      throw new Error(`Action ${action.action_id} has invalid confidence.`);
    }
    if (!['low', 'medium', 'high'].includes(action.risk)) throw new Error(`Action ${action.action_id} has invalid risk.`);
    if (!['pending', 'approved', 'rejected'].includes(action.decision)) throw new Error(`Action ${action.action_id} has invalid decision.`);
    if (!['deterministic', 'semantic', 'llm'].includes(action.source)) throw new Error(`Action ${action.action_id} has invalid source.`);
    if (action.source === 'llm' && action.review_required !== true) {
      throw new Error(`LLM action ${action.action_id} must require human review.`);
    }
    if (!Array.isArray(action.depends_on) || action.depends_on.some((id) => typeof id !== 'string')) {
      throw new Error(`Action ${action.action_id} has invalid dependencies.`);
    }
    assertObject(action.before, `Action ${action.action_id} before state`);
    assertObject(action.after, `Action ${action.action_id} after state`);
    assertObject(action.mutation, `Action ${action.action_id} mutation`);
    validateMutation(action);
    if (action.action_type === 'policy-migration') validatePolicyMigration(action);
    const memoryIds = new Set(action.memory_ids);
    for (const stateId of [...Object.keys(action.before), ...Object.keys(action.after)]) {
      if (!memoryIds.has(stateId)) throw new Error(`Action ${action.action_id} has state for an undeclared memory: ${stateId}`);
    }
    if (
      (action.mutation.kind === 'update' || action.mutation.kind === 'move' || action.mutation.kind === 'delete' || action.mutation.kind === 'repair') &&
      !memoryIds.has(action.mutation.id)
    ) {
      throw new Error(`Action ${action.action_id} mutates an undeclared memory.`);
    }
    if (
      action.mutation.kind === 'supersede' &&
      (!memoryIds.has(action.mutation.predecessor_id) || !memoryIds.has(action.mutation.successor_id))
    ) {
      throw new Error(`Action ${action.action_id} supersedes undeclared memories.`);
    }
    if (
      (action.mutation.kind === 'delete' || action.mutation.kind === 'supersede' || action.mutation.kind === 'manual' || action.mutation.kind === 'alias-remove') &&
      action.review_required !== true
    ) {
      throw new Error(`Destructive or manual action ${action.action_id} must require human review.`);
    }
  }

  for (const action of actions) {
    for (const dependency of action.depends_on) {
      if (dependency === action.action_id || !ids.has(dependency)) {
        throw new Error(`Action ${action.action_id} has an invalid dependency: ${dependency}`);
      }
    }
  }
  topologicallySortActions(actions);
  return value as unknown as AuditPlan;
}

export function topologicallySortActions(actions: AuditAction[]): AuditAction[] {
  const byId = new Map(actions.map((action) => [action.action_id, action]));
  const remaining = new Set(byId.keys());
  const completed = new Set<string>();
  const sorted: AuditAction[] = [];
  while (remaining.size) {
    let progressed = false;
    for (const id of [...remaining].sort()) {
      const action = byId.get(id)!;
      if (action.depends_on.every((dependency) => completed.has(dependency))) {
        sorted.push(action);
        completed.add(id);
        remaining.delete(id);
        progressed = true;
      }
    }
    if (!progressed) throw new Error('Audit plan contains a dependency cycle.');
  }
  return sorted;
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

export async function writeAuditPlan(path: string, plan: AuditPlan): Promise<void> {
  validateAuditPlan(plan);
  await writeJsonAtomic(path, plan);
}

export async function readAuditPlan(path: string): Promise<AuditPlan> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf-8'));
  } catch (error) {
    throw new Error(`Unable to read audit plan ${path}: ${(error as Error).message}`);
  }
  return validateAuditPlan(parsed);
}

export async function rewriteAuditPlan(
  path: string,
  plan: Omit<AuditPlan, 'plan_hash'> | AuditPlan,
): Promise<AuditPlan> {
  const { plan_hash: _ignored, ...payload } = plan as AuditPlan;
  const finalized = finalizePlan(payload);
  await writeAuditPlan(path, finalized);
  return finalized;
}
