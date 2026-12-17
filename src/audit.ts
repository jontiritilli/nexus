import { homedir } from 'node:os';
import { basename, isAbsolute, join, posix, relative, sep } from 'node:path';
import { readdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import matter from 'gray-matter';
import {
  deriveMemorySummary,
  MEMORY_INJECTION_POLICIES,
  LEGACY_NEVER,
  MEMORY_SENSITIVITIES,
  MEMORY_STATUSES,
  MAX_MEMORY_CITATIONS,
  type MemoryCitation,
} from './memory-schema.js';
import { embed, memoryEmbedText } from './embeddings.js';
import { createCitationChecker, verifiedCitations, type CitationCheck } from './citations.js';
import { readEvents } from './provenance.js';
import { controlTokenFindings, secretFindings } from './content-guards.js';
import { gitRemoteProjectId, loadProjectAliases, normalizeProjectId, readRawProjectAliases, slugifyProject } from './project.js';
import {
  isPruneCandidate,
  listCanonicalMemoryFiles,
  parseMemoryFile,
  type Memory,
  type MemoryMovePatch,
  type MemoryRepairPatch,
  type MemoryType,
  type MemoryUpdatePatch,
  type Tier,
} from './vault.js';
import {
  AUDIT_PLAN_SCHEMA_VERSION,
  AUDIT_TOOL_VERSION,
  computeActionId,
  finalizePlan,
  memoryToAuditState,
  patchAuditState,
  type AuditAction,
  type AuditActionSource,
  type AuditActionType,
  type AuditMemoryState,
  type AuditMutation,
  type AuditPlan,
  type AuditRisk,
  fingerprintVault,
  POLICY_MIGRATION_SOURCE,
} from './audit-plan.js';
import { BUILD_INFO } from './version.js';

const TYPE_TO_SUBDIR: Record<MemoryType, string> = {
  preference: 'preferences',
  pattern: 'patterns',
  context: 'context',
  style: 'style',
  decision: 'decisions',
};
const SUBDIR_TO_TYPE = new Map(
  Object.entries(TYPE_TO_SUBDIR).map(([type, subdir]) => [subdir, type as MemoryType]),
);
const MEMORY_TYPES = Object.keys(TYPE_TO_SUBDIR) as MemoryType[];
const GENERIC_SINGLETON_TAGS = new Set(['general', 'memory', 'misc', 'note', 'notes', 'other']);

interface ScannedMemory {
  memory: Memory;
  state: AuditMemoryState;
  data: Record<string, unknown>;
  physical: { tier: Tier; project: string; type: MemoryType };
  repair?: {
    patch: MemoryRepairPatch;
    reasons: string[];
    reviewRequired: boolean;
  };
}

export interface MalformedAuditRecord {
  id: string;
  file_path: string;
  issues: string[];
}

export interface LlmAuditSuggestion {
  action_type: 'compound-memory' | 'prose-supersession' | 'scope-normalization';
  memory_ids: string[];
  confidence: number;
  evidence: string[];
  explanation: string;
  instructions: string;
}

export interface AnalyzeVaultOptions {
  generatedAt?: string;
  build?: string;
  semantic?: boolean;
  semanticThreshold?: number;
  embedder?: (text: string) => Promise<number[]>;
  llmSuggestions?: LlmAuditSuggestion[];
  nowMs?: number;
  /** Propose only the N4 policy migration, skipping every other analysis. */
  policyMigrationOnly?: boolean;
  /** Root holding project repositories, for citation checks. Defaults to ~/dev. */
  devRoot?: string;
}

export interface AuditAnalysis {
  plan: AuditPlan;
  scanned: number;
  malformed: number;
  counts: Partial<Record<AuditActionType, number>>;
}

interface ActionInput {
  action_type: AuditActionType;
  memory_ids: string[];
  before: Record<string, AuditMemoryState | null>;
  after: Record<string, AuditMemoryState | null>;
  confidence: number;
  evidence: string[];
  explanation: string;
  depends_on?: string[];
  risk: AuditRisk;
  review_required: boolean;
  source: AuditActionSource;
  mutation: AuditMutation;
}

function makeAction(input: ActionInput): AuditAction {
  const draft = {
    ...input,
    memory_ids: [...new Set(input.memory_ids)].sort(),
    evidence: [...new Set(input.evidence)].sort(),
    depends_on: [...new Set(input.depends_on ?? [])].sort(),
  };
  return {
    ...draft,
    action_id: computeActionId(draft),
    decision: 'pending',
  };
}

function normalizeContent(content: string): string {
  return content.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeTag(tag: string): string {
  return tag
    .trim()
    .toLowerCase()
    .replace(/[\s_.]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function scopesMatch(left: Memory, right: Memory): boolean {
  return left.tier === right.tier &&
    (left.tier === 'global' || left.canonical_project_id === right.canonical_project_id);
}

function compareKeeper(left: Memory, right: Memory): number {
  const active = (memory: Memory) => memory.status === 'active' ? 1 : 0;
  return active(right) - active(left) ||
    right.confidence - left.confidence ||
    right.weight - left.weight ||
    right.evidence_refs.length - left.evidence_refs.length ||
    left.created.localeCompare(right.created) ||
    left.id.localeCompare(right.id);
}

function moveAfterState(
  state: AuditMemoryState,
  patch: MemoryMovePatch,
): AuditMemoryState {
  const type = patch.type ?? state.type;
  const tier = patch.tier ?? state.tier;
  const project = tier === 'global' ? '' : (patch.project ?? state.project);
  const canonicalProject = tier === 'global'
    ? ''
    : normalizeProjectId(patch.canonical_project_id ?? project);
  const filename = posix.basename(state.file_path);
  const filePath = tier === 'global'
    ? posix.join('global', TYPE_TO_SUBDIR[type], filename)
    : posix.join('projects', normalizeProjectId(project), TYPE_TO_SUBDIR[type], filename);
  return {
    ...state,
    type,
    tier,
    project,
    canonical_project_id: canonicalProject,
    file_path: filePath,
  };
}

function inferPhysicalLocation(vaultPath: string, filePath: string): {
  tier: Tier;
  project: string;
  type: MemoryType;
} | null {
  const parts = relative(vaultPath, filePath).split(sep);
  if (parts[0] === 'global' && parts.length >= 3) {
    const type = SUBDIR_TO_TYPE.get(parts[1]);
    return type ? { tier: 'global', project: '', type } : null;
  }
  if (parts[0] === 'projects' && parts.length >= 4) {
    const type = SUBDIR_TO_TYPE.get(parts[2]);
    return type ? { tier: 'project', project: parts[1], type } : null;
  }
  return null;
}

function validDate(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function canonicalTags(value: unknown): string[] {
  const tags = Array.isArray(value)
    ? value.filter((tag): tag is string => typeof tag === 'string')
    : typeof value === 'string'
      ? value.split(',')
      : [];
  return [...new Set(tags.map(normalizeTag).filter(Boolean))].sort();
}

function buildRepair(
  memory: Memory,
  data: Record<string, unknown>,
  physical: ScannedMemory['physical'],
  modifiedAt: string,
): ScannedMemory['repair'] {
  const reasons: string[] = [];
  let reviewRequired = false;
  const isSchemaV2 = data.schema_version === 2;
  const note = (reason: string, ambiguous = false) => {
    reasons.push(reason);
    reviewRequired ||= ambiguous;
  };

  const id = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : memory.id;
  if (data.id !== id) note('materialize missing or non-canonical id', data.id !== undefined);
  const type = MEMORY_TYPES.includes(data.type as MemoryType) ? data.type as MemoryType : physical.type;
  if (data.type !== type) note('materialize type from physical directory', data.type !== undefined);
  const tier = ['global', 'project'].includes(data.tier as string) ? data.tier as Tier : physical.tier;
  if (data.tier !== tier) note('materialize tier from physical directory', data.tier !== undefined);
  const sourceProject = tier === 'project'
    ? (typeof data.project === 'string' && data.project.trim() ? data.project : physical.project)
    : '';
  const project = tier === 'project' ? normalizeProjectId(sourceProject) : '';
  const canonicalProject = project;
  if (data.project !== project || data.canonical_project_id !== canonicalProject) {
    note('normalize project and canonical project identity', typeof data.project === 'string' && /[\\/]/.test(data.project));
  }

  const rawTagsAreValid = Array.isArray(data.tags) && data.tags.every((tag) => typeof tag === 'string');
  const normalizedTags = canonicalTags(data.tags);
  const tags = isSchemaV2 && rawTagsAreValid
    ? (data.tags as string[]).map((tag) => tag.trim()).filter(Boolean)
    : normalizedTags;
  if (!rawTagsAreValid || (!isSchemaV2 && stableJsonForComparison(data.tags) !== stableJsonForComparison(normalizedTags))) {
    note('normalize legacy tag representation', typeof data.tags === 'string');
  }
  const created = validDate(data.created) ?? modifiedAt;
  if (!validDate(data.created)) note('repair created timestamp', data.created !== undefined);
  const lastAccessed = validDate(data.last_accessed) ?? created;
  if (!validDate(data.last_accessed)) note('repair last_accessed timestamp', data.last_accessed !== undefined);
  const lastDecayed = validDate(data.last_decayed) ?? created;
  if (!validDate(data.last_decayed)) note('repair last_decayed timestamp', data.last_decayed !== undefined);
  const finite = (value: unknown, fallback: number, field: string): number => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    note(`repair ${field}`, value !== undefined);
    return fallback;
  };
  const accessCount = Math.max(0, Math.floor(finite(data.access_count, 0, 'access_count')));
  const confidence = Math.max(0, Math.min(1, finite(data.confidence, 1, 'confidence')));
  const weight = Math.max(0, Math.min(1, finite(data.weight, 0.5, 'weight')));
  if (!isSchemaV2) note('upgrade schema_version to 2');
  const summary = typeof data.summary === 'string' && data.summary.trim()
    ? data.summary.trim()
    : deriveMemorySummary(memory.content);
  if (!isSchemaV2 && data.summary !== summary) note('materialize concise summary');
  const status = (MEMORY_STATUSES as readonly unknown[]).includes(data.status) ? data.status as Memory['status'] : memory.status;
  if (data.status !== status) note('materialize lifecycle status', data.status !== undefined);
  const supersedes = Array.isArray(data.supersedes)
    ? [...new Set(data.supersedes.filter((id): id is string => typeof id === 'string' && !!id.trim()).map((id) => id.trim()))]
    : [];
  if (stableJsonForComparison(data.supersedes) !== stableJsonForComparison(supersedes)) note('materialize supersession links', data.supersedes !== undefined);
  const observedAt = validDate(data.observed_at) ?? created;
  if (!validDate(data.observed_at)) note('materialize observed_at', data.observed_at !== undefined);
  const validFrom = validDate(data.valid_from) ?? undefined;
  if (data.valid_from !== undefined && !validFrom) note('remove invalid valid_from', true);
  let expiresAt = validDate(data.expires_at) ?? undefined;
  if (data.expires_at !== undefined && !expiresAt) note('remove invalid expires_at', true);
  if (validFrom && expiresAt && Date.parse(expiresAt) <= Date.parse(validFrom)) {
    note('remove expires_at that is not after valid_from', true);
    expiresAt = undefined;
  }
  const evidenceRefs = Array.isArray(data.evidence_refs)
    ? [...new Set(data.evidence_refs.filter((ref): ref is string => typeof ref === 'string' && !!ref.trim()).map((ref) => ref.trim()))]
    : [];
  if (stableJsonForComparison(data.evidence_refs) !== stableJsonForComparison(evidenceRefs)) note('materialize evidence references', data.evidence_refs !== undefined);
  const sensitivity = (MEMORY_SENSITIVITIES as readonly unknown[]).includes(data.sensitivity)
    ? data.sensitivity as Memory['sensitivity']
    : memory.sensitivity;
  if (data.sensitivity !== sensitivity) note('materialize sensitivity', data.sensitivity !== undefined);
  const injectionPolicy = (MEMORY_INJECTION_POLICIES as readonly unknown[]).includes(data.injection_policy)
    ? data.injection_policy as Memory['injection_policy']
    : memory.injection_policy;
  if (data.injection_policy !== injectionPolicy && data.injection_policy !== LEGACY_NEVER) note('materialize injection policy', data.injection_policy !== undefined);

  if (!reasons.length) return undefined;
  return {
    patch: {
      id,
      type,
      tier,
      project,
      canonical_project_id: canonicalProject,
      tags,
      created,
      last_accessed: lastAccessed,
      last_decayed: lastDecayed,
      access_count: accessCount,
      confidence,
      weight,
      schema_version: 2,
      summary,
      status,
      supersedes,
      observed_at: observedAt,
      ...(validFrom ? { valid_from: validFrom } : {}),
      ...(expiresAt ? { expires_at: expiresAt } : {}),
      evidence_refs: evidenceRefs,
      sensitivity,
      injection_policy: injectionPolicy,
    },
    reasons,
    reviewRequired,
  };
}

function stableJsonForComparison(value: unknown): string {
  if (value === undefined) return 'undefined';
  return JSON.stringify(value);
}

/** The raw legacy policy as stored, since normal reads fold it into on_request. */
function isLegacyNever(data: Record<string, unknown>): boolean {
  return data.injection_policy === LEGACY_NEVER;
}

function legacyAwareState(state: AuditMemoryState, data: Record<string, unknown>): AuditMemoryState {
  return isLegacyNever(data) ? { ...state, injection_policy: LEGACY_NEVER } : state;
}

async function scanVault(vaultPath: string): Promise<{
  records: ScannedMemory[];
  malformed: MalformedAuditRecord[];
}> {
  const records: ScannedMemory[] = [];
  const malformed: MalformedAuditRecord[] = [];
  for (const filePath of (await listCanonicalMemoryFiles(vaultPath)).sort()) {
    const filePathRelative = relative(vaultPath, filePath).split(sep).join('/');
    const fallbackId = basename(filePath, '.md');
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf-8');
    } catch (error) {
      malformed.push({ id: fallbackId, file_path: filePathRelative, issues: [`unreadable: ${(error as Error).message}`] });
      continue;
    }
    try {
      // Disable gray-matter's global input cache. It caches the pre-parse file
      // before YAML succeeds, so a malformed document can appear valid on a
      // second audit in the same process.
      const document = matter(raw, {});
      const physical = inferPhysicalLocation(vaultPath, filePath);
      if (!physical) {
        malformed.push({ id: fallbackId, file_path: filePathRelative, issues: ['file is outside a canonical memory directory'] });
        continue;
      }
      const memory = parseMemoryFile(filePath, raw, fallbackId);
      if (!MEMORY_TYPES.includes(document.data.type as MemoryType)) memory.type = physical.type;
      if (!['global', 'project'].includes(document.data.tier as string)) memory.tier = physical.tier;
      if (document.data.project === undefined || document.data.project === '') memory.project = physical.project;
      if (!memory.canonical_project_id) memory.canonical_project_id = normalizeProjectId(memory.project);
      const modifiedAt = (await stat(filePath)).mtime.toISOString();
      records.push({
        memory,
        state: legacyAwareState(memoryToAuditState(vaultPath, memory), document.data),
        data: document.data,
        physical,
        repair: buildRepair(memory, document.data, physical, modifiedAt),
      });
    } catch (error) {
      malformed.push({ id: fallbackId, file_path: filePathRelative, issues: [`frontmatter parse failed: ${(error as Error).message}`] });
    }
  }
  return { records, malformed };
}

function addMalformedActions(actions: AuditAction[], malformed: MalformedAuditRecord[]): void {
  for (const record of malformed) {
    actions.push(makeAction({
      action_type: 'malformed-memory',
      memory_ids: [record.id],
      before: { [record.id]: null },
      after: { [record.id]: null },
      confidence: 1,
      evidence: [record.file_path, ...record.issues],
      explanation: `Memory ${record.id} has malformed or incomplete metadata and requires an explicit repair decision.`,
      risk: 'high',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'manual', instructions: `Repair ${record.file_path}: ${record.issues.join('; ')}` },
    }));
  }
}

function repairAfterState(state: AuditMemoryState, patch: MemoryRepairPatch): AuditMemoryState {
  const next: AuditMemoryState = {
    ...state,
    id: patch.id,
    schema_version: patch.schema_version,
    type: patch.type,
    tier: patch.tier,
    project: patch.project,
    canonical_project_id: patch.canonical_project_id,
    tags: [...patch.tags],
    summary: patch.summary,
    status: patch.status,
    supersedes: [...patch.supersedes],
    observed_at: patch.observed_at,
    evidence_refs: [...patch.evidence_refs],
    sensitivity: patch.sensitivity,
    injection_policy: patch.injection_policy,
    weight: patch.weight,
    confidence: patch.confidence,
    created: patch.created,
    last_accessed: patch.last_accessed,
    last_decayed: patch.last_decayed,
    access_count: patch.access_count,
  };
  if (patch.valid_from) next.valid_from = patch.valid_from;
  else delete next.valid_from;
  if (patch.expires_at) next.expires_at = patch.expires_at;
  else delete next.expires_at;
  return next;
}

function addSchemaUpgradeActions(actions: AuditAction[], records: ScannedMemory[]): Map<string, string> {
  const upgradeActionByMemoryId = new Map<string, string>();
  for (const record of records) {
    if (!record.repair) continue;
    const { patch, reasons, reviewRequired } = record.repair;
    const action = makeAction({
      action_type: 'schema-upgrade',
      memory_ids: [record.memory.id],
      before: { [record.memory.id]: record.state },
      after: { [record.memory.id]: repairAfterState(record.state, patch) },
      confidence: reviewRequired ? 0.9 : 1,
      evidence: [record.state.file_path, ...reasons],
      explanation: 'Materialize legacy or incomplete metadata as one canonical schema-v2 record.',
      risk: reviewRequired ? 'medium' : 'low',
      review_required: reviewRequired,
      source: 'deterministic',
      mutation: { kind: 'repair', id: record.memory.id, patch },
    });
    actions.push(action);
    upgradeActionByMemoryId.set(record.memory.id, action.action_id);
  }
  return upgradeActionByMemoryId;
}

function schemaUpgradeDependencies(
  upgradeActionByMemoryId: Map<string, string>,
  memoryIds: string[],
): string[] {
  return memoryIds
    .map((id) => upgradeActionByMemoryId.get(id))
    .filter((id): id is string => !!id);
}

function addDuplicateIdActions(actions: AuditAction[], records: ScannedMemory[]): void {
  const groups = new Map<string, ScannedMemory[]>();
  for (const record of records) {
    const group = groups.get(record.memory.id) ?? [];
    group.push(record);
    groups.set(record.memory.id, group);
  }
  for (const [id, group] of groups) {
    if (group.length < 2) continue;
    actions.push(makeAction({
      action_type: 'duplicate-id',
      memory_ids: [id],
      before: { [id]: group[0].state },
      after: { [id]: group[0].state },
      confidence: 1,
      evidence: group.map((record) => record.state.file_path),
      explanation: `${group.length} files claim the same logical memory ID. This is ambiguous and cannot be changed automatically.`,
      risk: 'high',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'manual', instructions: `Choose a canonical file for duplicate ID ${id} and assign new IDs or archive the others.` },
    }));
  }
}

// A pair already linked by supersession or a recorded split is a resolved
// duplicate; re-reporting it only produces manual findings with nothing to do.
function hasLineage(left: Memory, right: Memory): boolean {
  if (left.supersedes.includes(right.id) || right.supersedes.includes(left.id)) return true;
  return left.evidence_refs.some((ref) => ref.includes(right.id))
    || right.evidence_refs.some((ref) => ref.includes(left.id));
}

function duplicateAction(
  type: 'exact-duplicate' | 'semantic-duplicate',
  loser: ScannedMemory,
  keeper: ScannedMemory,
  confidence: number,
  evidence: string[],
  source: 'deterministic' | 'semantic',
  dependsOn: string[],
): AuditAction {
  if (
    scopesMatch(loser.memory, keeper.memory) &&
    ['active', 'contested'].includes(loser.memory.status) &&
    keeper.memory.status === 'active'
  ) {
    const loserAfter = patchAuditState(loser.state, {
      status: 'superseded',
      evidence_refs: [...new Set([...loser.state.evidence_refs, ...evidence])],
    } as MemoryUpdatePatch);
    const keeperAfter = {
      ...keeper.state,
      supersedes: [...new Set([...keeper.state.supersedes, loser.memory.id])],
      evidence_refs: [...new Set([...keeper.state.evidence_refs, ...evidence])],
    };
    return makeAction({
      action_type: type,
      memory_ids: [loser.memory.id, keeper.memory.id],
      before: { [loser.memory.id]: loser.state, [keeper.memory.id]: keeper.state },
      after: { [loser.memory.id]: loserAfter, [keeper.memory.id]: keeperAfter },
      confidence,
      evidence,
      depends_on: dependsOn,
      explanation: `${loser.memory.id} duplicates ${keeper.memory.id}; preserve history by superseding the weaker record.`,
      risk: type === 'exact-duplicate' ? 'medium' : 'high',
      review_required: true,
      source,
      mutation: {
        kind: 'supersede',
        predecessor_id: loser.memory.id,
        successor_id: keeper.memory.id,
        evidence_refs: evidence,
      },
    });
  }
  return makeAction({
    action_type: type,
    memory_ids: [loser.memory.id, keeper.memory.id],
    before: { [loser.memory.id]: loser.state, [keeper.memory.id]: keeper.state },
    after: { [loser.memory.id]: loser.state, [keeper.memory.id]: keeper.state },
    confidence,
    evidence,
    depends_on: dependsOn,
    explanation: `${loser.memory.id} duplicates ${keeper.memory.id}, but their scopes or lifecycle states prevent automatic supersession.`,
    risk: 'high',
    review_required: true,
    source,
    mutation: { kind: 'manual', instructions: 'Resolve the duplicate after choosing the correct scope and active record.' },
  });
}

function addExactDuplicateActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  exactPairs: Set<string>,
  exactLosers: Set<string>,
  upgradeActionByMemoryId: Map<string, string>,
): void {
  const groups = new Map<string, ScannedMemory[]>();
  for (const record of records) {
    const normalized = normalizeContent(record.memory.content);
    if (!normalized) continue;
    const group = groups.get(normalized) ?? [];
    group.push(record);
    groups.set(normalized, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [keeper, ...duplicates] = [...group].sort((a, b) => compareKeeper(a.memory, b.memory));
    for (const loser of duplicates) {
      if (hasLineage(loser.memory, keeper.memory)) continue;
      const pair = [loser.memory.id, keeper.memory.id].sort().join('\0');
      exactPairs.add(pair);
      exactLosers.add(loser.memory.id);
      actions.push(duplicateAction(
        'exact-duplicate',
        loser,
        keeper,
        1,
        [`normalized content is identical`, loser.state.file_path, keeper.state.file_path],
        'deterministic',
        schemaUpgradeDependencies(upgradeActionByMemoryId, [loser.memory.id, keeper.memory.id]),
      ));
    }
  }
}

function addEmptyActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  upgradeActionByMemoryId: Map<string, string>,
): void {
  for (const record of records) {
    if (record.memory.content.trim()) continue;
    if (record.memory.status === 'active' || record.memory.status === 'contested') {
      const patch: MemoryUpdatePatch = { status: 'archived' };
      actions.push(makeAction({
        action_type: 'empty-memory',
        memory_ids: [record.memory.id],
        before: { [record.memory.id]: record.state },
        after: { [record.memory.id]: patchAuditState(record.state, patch) },
        confidence: 1,
        evidence: [record.state.file_path, 'memory body is empty'],
        depends_on: schemaUpgradeDependencies(upgradeActionByMemoryId, [record.memory.id]),
        explanation: 'An empty memory cannot contribute useful context; archive it while preserving history.',
        risk: 'medium',
        review_required: true,
        source: 'deterministic',
        mutation: { kind: 'update', id: record.memory.id, patch },
      }));
    } else {
      actions.push(makeAction({
        action_type: 'empty-memory',
        memory_ids: [record.memory.id],
        before: { [record.memory.id]: record.state },
        after: { [record.memory.id]: null },
        confidence: 1,
        evidence: [record.state.file_path, `already ${record.memory.status}`],
        depends_on: schemaUpgradeDependencies(upgradeActionByMemoryId, [record.memory.id]),
        explanation: 'This inactive memory is empty and can be deleted after review.',
        risk: 'high',
        review_required: true,
        source: 'deterministic',
        mutation: { kind: 'delete', id: record.memory.id },
      }));
    }
  }
}

function addScopeActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  upgradeActionByMemoryId: Map<string, string>,
): void {
  for (const record of records) {
    if (!MEMORY_TYPES.includes(record.memory.type) || !['global', 'project'].includes(record.memory.tier)) continue;
    const normalizedProject = record.memory.tier === 'project'
      ? normalizeProjectId(record.memory.canonical_project_id || record.memory.project || record.physical.project)
      : '';
    const projectWasPath = isAbsolute(record.memory.project) || /[\\/]/.test(record.memory.project);
    const structuralMismatch = record.memory.type !== record.physical.type ||
      record.memory.tier !== record.physical.tier ||
      (record.memory.tier === 'project' && normalizeProjectId(record.physical.project) !== normalizedProject);
    const identityMismatch = record.memory.canonical_project_id !== normalizedProject || projectWasPath ||
      (record.memory.tier === 'global' && !!record.memory.project);
    if (!structuralMismatch && (!identityMismatch || record.repair)) continue;
    if (record.memory.tier === 'project' && !normalizedProject) continue;
    const patch: MemoryMovePatch = {
      type: record.memory.type,
      tier: record.memory.tier,
      project: record.memory.tier === 'project' ? normalizedProject : '',
      canonical_project_id: normalizedProject,
    };
    actions.push(makeAction({
      action_type: 'scope-normalization',
      memory_ids: [record.memory.id],
      before: { [record.memory.id]: record.state },
      after: { [record.memory.id]: moveAfterState(record.state, patch) },
      confidence: structuralMismatch ? 0.98 : 0.92,
      evidence: [
        `physical=${record.physical.tier}/${record.physical.project || '-'}:${record.physical.type}`,
        `metadata=${record.memory.tier}/${record.memory.project || '-'}:${record.memory.type}`,
        `canonical_project_id=${normalizedProject || '-'}`,
      ],
      depends_on: schemaUpgradeDependencies(upgradeActionByMemoryId, [record.memory.id]),
      explanation: 'Normalize project identity and move the file so its physical location agrees with its metadata.',
      risk: 'medium',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'move', id: record.memory.id, patch },
    }));
  }
}

/**
 * Map each project directory's slug to the ID its git remote gives it, for the
 * directories where the two differ. Directories without a remote are left out.
 */
function remoteProjectRemaps(devRoot: string): Map<string, string> {
  const remaps = new Map<string, string>();
  let entries;
  try {
    entries = readdirSync(devRoot, { withFileTypes: true });
  } catch {
    return remaps;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const slug = normalizeProjectId(entry.name);
    const remoteId = normalizeProjectId(gitRemoteProjectId(`${devRoot}/${entry.name}`));
    if (slug && remoteId && slug !== remoteId && !remaps.has(slug)) remaps.set(slug, remoteId);
  }
  return remaps;
}

function addProjectIdActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  devRoot: string,
  upgradeActionByMemoryId: Map<string, string>,
): void {
  const remaps = remoteProjectRemaps(devRoot);
  if (!remaps.size) return;
  const targetSlugs = new Set(records.map((record) => normalizeProjectId(record.physical.project)));
  for (const record of records) {
    if (record.repair || record.memory.tier !== 'project' || record.physical.tier !== 'project') continue;
    const slug = normalizeProjectId(record.physical.project);
    const target = remaps.get(slug);
    if (!target || normalizeProjectId(record.memory.canonical_project_id) !== slug) continue;
    const patch: MemoryMovePatch = {
      type: record.memory.type,
      tier: 'project',
      project: target,
      canonical_project_id: target,
    };
    actions.push(makeAction({
      action_type: 'project-id-migration',
      memory_ids: [record.memory.id],
      before: { [record.memory.id]: record.state },
      after: { [record.memory.id]: moveAfterState(record.state, patch) },
      confidence: 1,
      evidence: [
        `directory=${slug}`,
        `git remote=${target}`,
        ...(targetSlugs.has(target) ? [`project ${target} already holds memories; they will share one scope`] : []),
      ],
      depends_on: schemaUpgradeDependencies(upgradeActionByMemoryId, [record.memory.id]),
      explanation: `The repository's git remote names it ${target}, not ${slug}. Move the memory to the remote-derived ID and keep ${slug} as an alias.`,
      risk: 'medium',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'move', id: record.memory.id, patch },
    }));
  }
}

/**
 * Malformed aliases only: an empty or non-string target, or a target equal to
 * the old slug. An alias nothing uses today is not stale. It still protects
 * saves, hooks, and other machines that emit the old name, and nothing in the
 * vault can show that none of them do.
 */
function addStaleAliasActions(actions: AuditAction[], vaultPath: string): void {
  const aliases = readRawProjectAliases(vaultPath);
  for (const key of Object.keys(aliases).sort()) {
    const oldSlug = slugifyProject(key);
    const raw = aliases[key];
    const target = typeof raw === 'string' ? raw : '';
    const targetSlug = slugifyProject(target);
    if (oldSlug && targetSlug && targetSlug !== oldSlug) continue;
    actions.push(makeAction({
      action_type: 'alias-stale',
      memory_ids: [],
      before: {},
      after: {},
      confidence: 1,
      evidence: [`alias=${key}`, `target=${JSON.stringify(raw)}`, 'alias target is empty or equals the old slug'],
      explanation: `Project alias ${key} is malformed and has no effect. Remove it.`,
      risk: 'low',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'alias-remove', alias: key, target },
    }));
  }
}

function addTagActions(actions: AuditAction[], records: ScannedMemory[]): void {
  const frequencies = new Map<string, number>();
  for (const record of records) {
    if (record.repair) continue;
    for (const tag of new Set(record.memory.tags.map(normalizeTag).filter(Boolean))) {
      frequencies.set(tag, (frequencies.get(tag) ?? 0) + 1);
    }
  }
  for (const record of records) {
    if (record.repair) continue;
    const normalized = [...new Set(record.memory.tags.map(normalizeTag).filter(Boolean))];
    const removable = normalized.filter((tag) => GENERIC_SINGLETON_TAGS.has(tag) && frequencies.get(tag) === 1);
    const proposed = normalized.filter((tag) => !removable.includes(tag)).sort();
    if (JSON.stringify(proposed) === JSON.stringify(record.memory.tags)) continue;
    const patch: MemoryUpdatePatch = { tags: proposed };
    actions.push(makeAction({
      action_type: 'tag-normalization',
      memory_ids: [record.memory.id],
      before: { [record.memory.id]: record.state },
      after: { [record.memory.id]: patchAuditState(record.state, patch) },
      confidence: removable.length ? 0.85 : 1,
      evidence: [
        `before=${JSON.stringify(record.memory.tags)}`,
        `after=${JSON.stringify(proposed)}`,
        ...(removable.length ? [`generic singleton tags=${removable.join(',')}`] : []),
      ],
      explanation: 'Normalize tag spelling, remove duplicates, and drop only generic singleton tags.',
      risk: removable.length ? 'medium' : 'low',
      review_required: removable.length > 0,
      source: 'deterministic',
      mutation: { kind: 'update', id: record.memory.id, patch },
    }));
  }
}

function addSummaryActions(actions: AuditAction[], records: ScannedMemory[]): void {
  for (const record of records) {
    if (!record.memory.content.trim()) continue;
    const explicitSummary = typeof record.data.summary === 'string' ? record.data.summary.trim() : '';
    if (!explicitSummary && !record.repair) {
      const patch: MemoryUpdatePatch = { summary: deriveMemorySummary(record.memory.content) };
      actions.push(makeAction({
        action_type: 'missing-summary',
        memory_ids: [record.memory.id],
        before: { [record.memory.id]: record.state },
        after: { [record.memory.id]: patchAuditState(record.state, patch) },
        confidence: 1,
        evidence: [record.state.file_path, 'summary frontmatter is missing or blank'],
        explanation: 'Persist the deterministic first-line summary currently derived only at read time.',
        risk: 'low',
        review_required: false,
        source: 'deterministic',
        mutation: { kind: 'update', id: record.memory.id, patch },
      }));
    }
  }
}

// Repository-relative or home/absolute paths with a file extension, optionally
// followed by :line or :start-end. The lookbehind skips URL path segments.
const CODE_PATH = /(?<![\w./~:-])((?:~\/|\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,5})(?::(\d+)(?:-(\d+))?)?/g;

function mentionedCitations(memory: Memory, check: (memory: Memory) => CitationCheck): MemoryCitation[] {
  const citations: MemoryCitation[] = [];
  const seen = new Set<string>();
  for (const match of memory.content.matchAll(CODE_PATH)) {
    const file = match[1];
    // Without a project root only absolute paths can be verified.
    if (!memory.canonical_project_id && !file.startsWith('/') && !file.startsWith('~/')) continue;
    if (seen.has(file)) continue;
    const lineStart = match[2] ? Number(match[2]) : undefined;
    const lineEnd = match[3] ? Number(match[3]) : undefined;
    const withLines: MemoryCitation = {
      file,
      ...(lineStart ? { line_start: lineStart } : {}),
      ...(lineEnd && lineStart && lineEnd >= lineStart ? { line_end: lineEnd } : {}),
    };
    const verified = verifiedCitations([withLines], memory.canonical_project_id, check);
    const citation = verified[0] ?? verifiedCitations([{ file }], memory.canonical_project_id, check)[0];
    if (!citation) continue;
    seen.add(file);
    citations.push(citation);
    if (citations.length >= MAX_MEMORY_CITATIONS) break;
  }
  return citations;
}

function addCitationActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  check: (memory: Memory) => CitationCheck,
): void {
  for (const record of records) {
    if (record.memory.status !== 'active' || record.repair) continue;
    if (!record.memory.citations?.length) {
      const citations = mentionedCitations(record.memory, check);
      if (!citations.length) continue;
      const patch: MemoryUpdatePatch = { citations };
      actions.push(makeAction({
        action_type: 'citation-backfill',
        memory_ids: [record.memory.id],
        before: { [record.memory.id]: record.state },
        after: { [record.memory.id]: patchAuditState(record.state, patch) },
        confidence: 0.9,
        evidence: [record.state.file_path, ...citations.map((citation) => `cites ${citation.file}`)],
        explanation: 'The memory names code paths that exist today; record them as citations so drift is detected.',
        risk: 'low',
        review_required: false,
        source: 'deterministic',
        mutation: { kind: 'update', id: record.memory.id, patch },
      }));
      continue;
    }
    const result = check(record.memory);
    if (result.status !== 'invalid' && result.status !== 'partial') continue;
    actions.push(makeAction({
      action_type: 'citation-invalid',
      memory_ids: [record.memory.id],
      before: { [record.memory.id]: record.state },
      after: { [record.memory.id]: record.state },
      confidence: 1,
      evidence: [record.state.file_path, ...result.failures],
      explanation: result.status === 'invalid'
        ? 'Every cited file, line, or symbol is gone, so the memory is withheld from injection. Update its citations and content, or archive it.'
        : 'Some cited code is gone; the memory is still injected with a drift marker. Update its citations.',
      risk: 'medium',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'manual', instructions: 'Re-point citations at the current code with update_memory, rewriting the content if the behavior changed, or archive the memory.' },
    }));
  }
}

/**
 * Seed `last_validated` for legacy memories from the strongest existing
 * signal (latest helpful feedback, else last access, else creation), so moving
 * the prune horizon onto validation changes no memory's eligibility on day one.
 */
function addValidationBackfillActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  lastHelpful: Map<string, string>,
): void {
  for (const record of records) {
    const memory = record.memory;
    if (record.repair || memory.last_validated) continue;
    if (memory.status !== 'active' && memory.status !== 'contested') continue;
    const candidates = [lastHelpful.get(memory.id), memory.last_accessed, memory.created]
      .filter((value): value is string => Boolean(value) && Number.isFinite(Date.parse(value!)));
    if (!candidates.length) continue;
    const seed = candidates.reduce((latest, value) => (Date.parse(value) > Date.parse(latest) ? value : latest));
    const source = seed === lastHelpful.get(memory.id) ? 'helpful feedback' : seed === memory.last_accessed ? 'last access' : 'creation';
    const patch: MemoryUpdatePatch = { last_validated: seed };
    actions.push(makeAction({
      action_type: 'validation-backfill',
      memory_ids: [memory.id],
      before: { [memory.id]: record.state },
      after: { [memory.id]: patchAuditState(record.state, patch) },
      confidence: 1,
      evidence: [record.state.file_path, `seeded from ${source} at ${seed}`],
      explanation: 'Record when this memory was last confirmed so prune ages it from validated use; the seed keeps its current eligibility.',
      risk: 'low',
      review_required: false,
      source: 'deterministic',
      mutation: { kind: 'update', id: memory.id, patch },
    }));
  }
}

/**
 * A deductive or inductive memory stands on its sources. When one is deleted,
 * superseded, or archived, flag the dependent for review; never cascade.
 * Lineage-only links (no level, or explicit, e.g. split successors) are not
 * dependencies and are not flagged.
 */
function addDerivationActions(actions: AuditAction[], records: ScannedMemory[]): void {
  const byId = new Map(records.map((record) => [record.memory.id, record.memory]));
  for (const record of records) {
    const memory = record.memory;
    if (memory.status !== 'active' || (memory.level !== 'deductive' && memory.level !== 'inductive')) continue;
    const broken = (memory.derived_from ?? []).flatMap((id) => {
      const source = byId.get(id);
      if (!source) return [`${id}: deleted`];
      return source.status === 'superseded' || source.status === 'archived' ? [`${id}: ${source.status}`] : [];
    });
    if (!broken.length) continue;
    actions.push(makeAction({
      action_type: 'derivation-orphan',
      memory_ids: [memory.id],
      before: { [memory.id]: record.state },
      after: { [memory.id]: record.state },
      confidence: 1,
      evidence: [record.state.file_path, `level=${memory.level}`, ...broken],
      explanation: `This ${memory.level} memory depends on sources that are no longer active; confirm it still holds, re-derive it, or archive it.`,
      risk: 'medium',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'manual', instructions: 'Re-check the conclusion against the current sources; update derived_from and content, supersede it, or archive it.' },
    }));
  }
}

function addStaleActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  nowMs: number,
  upgradeActionByMemoryId: Map<string, string>,
): void {
  for (const record of records) {
    if (record.memory.status !== 'active' || record.memory.access_count <= 0) continue;
    if (!isPruneCandidate(record.memory, { nowMs })) continue;
    const patch: MemoryUpdatePatch = { status: 'archived' };
    actions.push(makeAction({
      action_type: 'stale-memory',
      memory_ids: [record.memory.id],
      before: { [record.memory.id]: record.state },
      after: { [record.memory.id]: patchAuditState(record.state, patch) },
      confidence: 0.9,
      evidence: [
        `last_accessed=${record.memory.last_accessed || record.memory.created}`,
        `lifetime_access_count=${record.memory.access_count}`,
        `weight=${record.memory.weight}`,
      ],
      depends_on: schemaUpgradeDependencies(upgradeActionByMemoryId, [record.memory.id]),
      explanation: 'This memory is clearly stale despite historical accesses; archive it instead of deleting it.',
      risk: 'medium',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'update', id: record.memory.id, patch },
    }));
  }
}

/**
 * A compound record must be both long and structurally multi-part. Section
 * markers cover the three conventions actually present in the corpus: Markdown
 * headings, `=== RULE ===` dividers, and ALL-CAPS label lines.
 */
export function compoundStructure(content: string): {
  bulletCount: number;
  headingCount: number;
  sectionCount: number;
  paragraphCount: number;
  sentenceCount: number;
  characters: number;
} {
  const lines = content.split('\n');
  const headingCount = lines.filter((line) => /^\s*#{2,}\s+/.test(line)).length;
  const ruleCount = lines.filter((line) => /^\s*={3,}[^=]+={3,}\s*$/.test(line)).length;
  const capLabelCount = lines.filter((line) => /^\s*[A-Z][A-Z0-9 ,'()/+&-]{7,}\s*[:=]/.test(line)).length;
  return {
    bulletCount: lines.filter((line) => /^\s*[-*]\s+/.test(line)).length,
    headingCount,
    sectionCount: headingCount + ruleCount + capLabelCount,
    paragraphCount: content.split(/\n\s*\n/).map((block) => block.trim()).filter((block) => block.length > 200).length,
    sentenceCount: content.split(/[.!?](?:\s|$)/).filter((sentence) => sentence.trim().length > 20).length,
    characters: content.length,
  };
}

/** Length floor for a compound-split proposal. See COMPOUND_MIN_CHARACTERS rationale in the P4 plan. */
const COMPOUND_MIN_CHARACTERS = 5500;

/**
 * Words long enough to carry meaning, with UUID-ish hex runs dropped so a
 * generated identifier never counts as a shared term.
 */
function meaningfulTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 4 && !/^[0-9a-f]{8,}$/.test(token)),
  );
}

function titleTokens(memory: Memory): Set<string> {
  return meaningfulTokens(`${memory.title ?? ''} ${memory.id}`);
}

// "replace" and "supersede" are not lineage when they are one option in a list
// of verbs ("merge, supersede, or save as new"): after a comma or bracket, or
// before "or", they name a choice, not a change over time.
// "used to" only signals lineage in its habitual-past sense ("we used to deploy
// with Jenkins"); after a comma, bracket, or form of "be" it means "in order to"
// ("COUNT, used to illustrate", "is used to compute").
const SUPERSESSION_TRIGGER =
  /(?<![,(]\s*)\b(?:replaces?|supersedes?)\b(?!\s*,?\s*or\b)|\b(?:no longer|previously)\b|(?<!(?:[,(]|\b(?:is|are|was|were|be|been|being|gets?|got))\s*)\bused to\b/i;

/**
 * Temporal-change prose is only actionable if the sentence carrying the trigger
 * word actually names something else in the corpus. Whole-memory tag overlap is
 * far too loose a proxy: it matched five unrelated records for every real one,
 * and it fires on mechanical uses of the word ("simulateMulligan replaces up to
 * three Atlas cards", "run with --replace"). Requiring the trigger sentence to
 * name the candidate keeps only prose that is genuinely about lineage.
 */
function findPlausiblePredecessor(record: ScannedMemory, records: ScannedMemory[]): ScannedMemory | undefined {
  const subject = record.memory;
  const subjectTitle = titleTokens(subject);
  const subjectCreated = Date.parse(subject.created || '') || 0;

  const triggerTokens = meaningfulTokens(
    subject.content
      .split(/(?<=[.!?])\s+/)
      .filter((sentence) => SUPERSESSION_TRIGGER.test(sentence))
      .join(' '),
  );
  if (!triggerTokens.size) return undefined;

  return records.find((candidate) => {
    const other = candidate.memory;
    if (other.id === subject.id) return false;
    if (other.tier !== subject.tier) return false;
    if (other.canonical_project_id !== subject.canonical_project_id) return false;
    const otherCreated = Date.parse(other.created || '') || 0;
    if (!(otherCreated < subjectCreated)) return false;
    // The naming token must be distinctive to the candidate. Tokens the subject
    // already has in its own title only prove the two records share a topic —
    // "the mulligan simulator replaces up to three cards" names its own subject,
    // not a predecessor. Either the trigger sentence names the candidate
    // unambiguously (two distinctive tokens), or it names it once and the two
    // records are already on the same subject.
    const otherTitle = [...titleTokens(other)];
    const distinctive = otherTitle.filter((token) => triggerTokens.has(token) && !subjectTitle.has(token)).length;
    if (distinctive >= 2) return true;
    const sharedTopic = otherTitle.filter((token) => subjectTitle.has(token)).length;
    return distinctive >= 1 && sharedTopic >= 2;
  });
}

function addHeuristicReviewActions(actions: AuditAction[], records: ScannedMemory[]): void {
  for (const record of records) {
    const content = record.memory.content;
    if (
      SUPERSESSION_TRIGGER.test(content) &&
      record.memory.status === 'active' &&
      !record.memory.supersedes.length
    ) {
      const predecessor = findPlausiblePredecessor(record, records);
      // A predecessor that is already archived or linked leaves nothing to do,
      // so it is not reported.
      if (
        predecessor &&
        ['active', 'contested'].includes(predecessor.memory.status) &&
        !hasLineage(record.memory, predecessor.memory)
      ) {
        const refs = ['audit:prose-supersession'];
        const predecessorAfter = patchAuditState(predecessor.state, {
          status: 'superseded',
          evidence_refs: [...new Set([...predecessor.state.evidence_refs, ...refs])],
        } as MemoryUpdatePatch);
        const successorAfter = {
          ...record.state,
          supersedes: [...new Set([...record.state.supersedes, predecessor.memory.id])],
          evidence_refs: [...new Set([...record.state.evidence_refs, ...refs])],
        };
        actions.push(makeAction({
          action_type: 'prose-supersession',
          memory_ids: [record.memory.id, predecessor.memory.id],
          before: { [record.memory.id]: record.state, [predecessor.memory.id]: predecessor.state },
          after: { [record.memory.id]: successorAfter, [predecessor.memory.id]: predecessorAfter },
          confidence: 0.65,
          evidence: [
            record.state.file_path,
            'temporal-change language detected',
            `candidate_predecessor=${predecessor.memory.id}`,
          ],
          explanation: `${record.memory.id} describes a change over time and names ${predecessor.memory.id}. If it replaced that memory, supersede it so the older one stops being injected.`,
          risk: 'high',
          review_required: true,
          source: 'deterministic',
          mutation: {
            kind: 'supersede',
            predecessor_id: predecessor.memory.id,
            successor_id: record.memory.id,
            evidence_refs: refs,
          },
        }));
      }
    }

    // Archived and superseded records are dead; proposing a split for them
    // recurs on every run and can never be actioned.
    if (record.memory.status !== 'active') continue;

    const structure = compoundStructure(content);
    if (
      structure.characters >= COMPOUND_MIN_CHARACTERS &&
      (structure.sectionCount >= 2 || structure.paragraphCount >= 4)
    ) {
      actions.push(makeAction({
        action_type: 'compound-memory',
        memory_ids: [record.memory.id],
        before: { [record.memory.id]: record.state },
        after: { [record.memory.id]: record.state },
        confidence: structure.sectionCount >= 3 || structure.paragraphCount >= 5 ? 0.85 : 0.75,
        evidence: [
          `characters=${structure.characters}`,
          `section_count=${structure.sectionCount}`,
          `paragraph_count=${structure.paragraphCount}`,
          `bullet_count=${structure.bulletCount}`,
          `heading_count=${structure.headingCount}`,
          `sentence_count=${structure.sentenceCount}`,
        ],
        explanation: 'This memory is long and splits into several distinct sections that are each independently useful.',
        risk: 'high',
        review_required: true,
        source: 'deterministic',
        mutation: { kind: 'manual', instructions: 'Draft atomic successor memories and archive or supersede this compound record after review.' },
      }));
    }
  }
}

export function sensitiveEvidence(content: string): string[] {
  // Same patterns the write path rejects, so content stored before the guards
  // existed is found and restricted; identity-like values are audit-only.
  const findings = [...secretFindings(content), ...controlTokenFindings(content)];
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(content)) findings.push('SSN-like value');
  return findings;
}

function addSensitiveActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  upgradeActionByMemoryId: Map<string, string>,
): void {
  for (const record of records) {
    const evidence = sensitiveEvidence(record.memory.content);
    if (!evidence.length) continue;
    if (record.memory.sensitivity === 'restricted' && record.memory.injection_policy === 'on_request') continue;
    const patch: MemoryUpdatePatch = { sensitivity: 'restricted', injection_policy: 'on_request' };
    actions.push(makeAction({
      action_type: 'sensitive-content',
      memory_ids: [record.memory.id],
      before: { [record.memory.id]: record.state },
      after: { [record.memory.id]: patchAuditState(record.state, patch) },
      confidence: 0.98,
      evidence,
      depends_on: schemaUpgradeDependencies(upgradeActionByMemoryId, [record.memory.id]),
      explanation: 'Credential or identity-like content should be restricted and kept out of automatic prompts. The record stays on_request, so an agent can still retrieve the full body through search or get_memory. Review it, and edit or archive the memory if the body should not be agent-readable.',
      risk: 'high',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'update', id: record.memory.id, patch },
    }));
  }
}

/**
 * N4: one action per record whose stored policy is the retired `never`. Reads the raw
 * frontmatter value because normal reads already fold it into on_request. A missing or
 * unknown value is not legacy and is left alone.
 */
function addPolicyMigrationActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  upgradeActionByMemoryId: Map<string, string>,
): void {
  for (const record of records) {
    if (!isLegacyNever(record.data)) continue;
    const patch: MemoryUpdatePatch = { injection_policy: 'on_request' };
    actions.push(makeAction({
      action_type: 'policy-migration',
      memory_ids: [record.memory.id],
      before: { [record.memory.id]: record.state },
      after: { [record.memory.id]: patchAuditState(record.state, patch) },
      confidence: 1,
      evidence: [record.state.file_path, 'injection_policy=never', POLICY_MIGRATION_SOURCE],
      depends_on: schemaUpgradeDependencies(upgradeActionByMemoryId, [record.memory.id]),
      explanation: `The retired injection policy "never" is replaced by on_request. ${record.memory.sensitivity === 'restricted' ? 'This restricted record becomes retrievable by agents on request. ' : ''}It still never enters automatic prompts.`,
      risk: 'medium',
      review_required: true,
      source: 'deterministic',
      mutation: { kind: 'update', id: record.memory.id, patch },
    }));
  }
}

function cosineSimilarity(left: number[], right: number[]): number {
  if (!left.length || left.length !== right.length) return -1;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  if (!leftNorm || !rightNorm) return -1;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

async function addSemanticActions(
  actions: AuditAction[],
  records: ScannedMemory[],
  exactPairs: Set<string>,
  exactLosers: Set<string>,
  threshold: number,
  embedder: (text: string) => Promise<number[]>,
  upgradeActionByMemoryId: Map<string, string>,
): Promise<void> {
  const eligible = records.filter((record) =>
    record.memory.content.trim() && !exactLosers.has(record.memory.id),
  );
  const vectors: number[][] = new Array(eligible.length);
  const concurrency = 8;
  for (let start = 0; start < eligible.length; start += concurrency) {
    const batch = eligible.slice(start, start + concurrency);
    const embedded = await Promise.all(batch.map((record) => embedder(memoryEmbedText(record.memory))));
    for (let offset = 0; offset < embedded.length; offset++) vectors[start + offset] = embedded[offset];
  }
  const edges = new Map<number, Set<number>>();
  const scores = new Map<string, number>();
  for (let leftIndex = 0; leftIndex < eligible.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < eligible.length; rightIndex++) {
      const left = eligible[leftIndex];
      const right = eligible[rightIndex];
      const pair = [left.memory.id, right.memory.id].sort().join('\0');
      if (exactPairs.has(pair)) continue;
      const similarity = cosineSimilarity(vectors[leftIndex], vectors[rightIndex]);
      if (similarity < threshold) continue;
      const leftEdges = edges.get(leftIndex) ?? new Set<number>();
      leftEdges.add(rightIndex);
      edges.set(leftIndex, leftEdges);
      const rightEdges = edges.get(rightIndex) ?? new Set<number>();
      rightEdges.add(leftIndex);
      edges.set(rightIndex, rightEdges);
      scores.set(`${leftIndex}\0${rightIndex}`, similarity);
    }
  }

  const visited = new Set<number>();
  for (const start of [...edges.keys()].sort((a, b) => a - b)) {
    if (visited.has(start)) continue;
    const component: number[] = [];
    const queue = [start];
    visited.add(start);
    while (queue.length) {
      const current = queue.shift()!;
      component.push(current);
      for (const neighbor of edges.get(current) ?? []) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          queue.push(neighbor);
        }
      }
    }
    const keeperIndex = [...component].sort((left, right) =>
      compareKeeper(eligible[left].memory, eligible[right].memory),
    )[0];
    const keeper = eligible[keeperIndex];
    for (const loserIndex of component.filter((index) => index !== keeperIndex).sort((a, b) => a - b)) {
      const scoreKey = `${Math.min(keeperIndex, loserIndex)}\0${Math.max(keeperIndex, loserIndex)}`;
      const similarity = scores.get(scoreKey);
      const loser = eligible[loserIndex];
      if (hasLineage(loser.memory, keeper.memory)) continue;
      if (similarity !== undefined) {
        actions.push(duplicateAction(
          'semantic-duplicate',
          loser,
          keeper,
          Math.min(0.99, similarity),
          [`cosine_similarity=${similarity.toFixed(4)}`, loser.state.file_path, keeper.state.file_path],
          'semantic',
          schemaUpgradeDependencies(upgradeActionByMemoryId, [loser.memory.id, keeper.memory.id]),
        ));
      } else {
        actions.push(makeAction({
          action_type: 'semantic-duplicate',
          memory_ids: [loser.memory.id, keeper.memory.id],
          before: { [loser.memory.id]: loser.state, [keeper.memory.id]: keeper.state },
          after: { [loser.memory.id]: loser.state, [keeper.memory.id]: keeper.state },
          confidence: threshold,
          evidence: ['transitive semantic duplicate cluster', loser.state.file_path, keeper.state.file_path],
          explanation: `${loser.memory.id} is connected to ${keeper.memory.id} only through a near-duplicate cluster and requires manual comparison.`,
          risk: 'high',
          review_required: true,
          source: 'semantic',
          mutation: { kind: 'manual', instructions: 'Compare these records directly before choosing a canonical successor.' },
        }));
      }
    }
  }
}

function addLlmSuggestions(
  actions: AuditAction[],
  records: ScannedMemory[],
  suggestions: LlmAuditSuggestion[],
): void {
  const byId = new Map(records.map((record) => [record.memory.id, record]));
  for (const suggestion of suggestions) {
    if (!['compound-memory', 'prose-supersession', 'scope-normalization'].includes(suggestion.action_type)) continue;
    const ids = [...new Set(suggestion.memory_ids)].filter((id) => byId.has(id));
    if (ids.length !== suggestion.memory_ids.length || ids.length === 0) continue;
    const before = Object.fromEntries(ids.map((id) => [id, byId.get(id)!.state]));
    actions.push(makeAction({
      action_type: suggestion.action_type,
      memory_ids: ids,
      before,
      after: { ...before },
      confidence: Math.max(0, Math.min(1, suggestion.confidence)),
      evidence: suggestion.evidence,
      explanation: suggestion.explanation,
      risk: 'high',
      review_required: true,
      source: 'llm',
      mutation: { kind: 'manual', instructions: suggestion.instructions },
    }));
  }
}

export async function analyzeVault(
  vaultPath: string,
  options: AnalyzeVaultOptions = {},
): Promise<AuditAnalysis> {
  const beforeFingerprint = await fingerprintVault(vaultPath);
  loadProjectAliases(vaultPath);
  const { records, malformed } = await scanVault(vaultPath);
  const actions: AuditAction[] = [];
  const exactPairs = new Set<string>();
  const exactLosers = new Set<string>();

  if (options.policyMigrationOnly) {
    addPolicyMigrationActions(actions, records, new Map());
  } else {
    addMalformedActions(actions, malformed);
    const upgradeActionByMemoryId = addSchemaUpgradeActions(actions, records);
    addDuplicateIdActions(actions, records);
    addExactDuplicateActions(actions, records, exactPairs, exactLosers, upgradeActionByMemoryId);
    addEmptyActions(actions, records, upgradeActionByMemoryId);
    addScopeActions(actions, records, upgradeActionByMemoryId);
    const devRoot = options.devRoot ?? (process.env.NEXUS_DEV_ROOT || join(homedir(), 'dev'));
    addProjectIdActions(actions, records, devRoot, upgradeActionByMemoryId);
    addStaleAliasActions(actions, vaultPath);
    addTagActions(actions, records);
    addSummaryActions(actions, records);
    addStaleActions(actions, records, options.nowMs ?? Date.now(), upgradeActionByMemoryId);
    addHeuristicReviewActions(actions, records);
    addSensitiveActions(actions, records, upgradeActionByMemoryId);
    addPolicyMigrationActions(actions, records, upgradeActionByMemoryId);
    addCitationActions(actions, records, createCitationChecker({ devRoot: options.devRoot }));
    const lastHelpful = new Map<string, string>();
    for (const event of await readEvents(vaultPath)) {
      if (event.event !== 'feedback' || event.outcome !== 'helpful') continue;
      const previous = lastHelpful.get(event.memory_id);
      if (!previous || Date.parse(event.ts) > Date.parse(previous)) lastHelpful.set(event.memory_id, event.ts);
    }
    addValidationBackfillActions(actions, records, lastHelpful);
    addDerivationActions(actions, records);
    if (options.semantic ?? true) {
      await addSemanticActions(
        actions,
        records,
        exactPairs,
        exactLosers,
        options.semanticThreshold ?? 0.88,
        options.embedder ?? embed,
        upgradeActionByMemoryId,
      );
    }
    if (options.llmSuggestions?.length) addLlmSuggestions(actions, records, options.llmSuggestions);
  }

  // Analysis must be read-only. Catch accidental metadata touches immediately.
  const afterFingerprint = await fingerprintVault(vaultPath);
  if (beforeFingerprint.fingerprint !== afterFingerprint.fingerprint) {
    throw new Error('Audit analysis changed the vault; refusing to emit a plan.');
  }

  const unique = new Map<string, AuditAction>();
  for (const action of actions) unique.set(action.action_id, action);
  const sortedActions = [...unique.values()].sort((left, right) => left.action_id.localeCompare(right.action_id));
  const plan = finalizePlan({
    schema_version: AUDIT_PLAN_SCHEMA_VERSION,
    vault_fingerprint: beforeFingerprint.fingerprint,
    generated_at: options.generatedAt ?? new Date().toISOString(),
    tool: {
      name: 'nexus',
      version: AUDIT_TOOL_VERSION,
      build: options.build ?? BUILD_INFO.display,
    },
    actions: sortedActions,
  });
  const counts: AuditAnalysis['counts'] = {};
  for (const action of sortedActions) counts[action.action_type] = (counts[action.action_type] ?? 0) + 1;
  return { plan, scanned: records.length + malformed.filter((item) => !records.some((record) => record.memory.id === item.id)).length, malformed: malformed.length, counts };
}
