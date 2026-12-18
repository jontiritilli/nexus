import { installSetupFiles, readSetupFile, type SetupChange } from './setup-files.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  open,
  readFile,
  writeFile,
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
} from 'fs/promises';
import { basename, isAbsolute, join, dirname, relative, resolve, sep } from 'path';
import { homedir } from 'os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import matter from 'gray-matter';
import {
  upsertMemoryEmbeddings,
  removeEmbedding,
  lookupById,
} from './embeddings.js';
import {
  logEvent,
  logMaintenanceEvent,
  readMaintenanceEvents,
  type MaintenanceEvent,
  logLifecycleOp,
  type ProvenanceEvent,
} from './provenance.js';
import {
  claimHash,
  guardAgainstTombstone,
  newOpId,
  tombstoneScope,
  writeBeforeImage,
  writeTombstone,
} from './tombstones.js';
import { loadProjectAliases, normalizeProjectId, sameProject } from './project.js';
import { assertStorableContent } from './content-guards.js';
import { assertRevision } from './revision.js';
import { corroborationBonus, readCorroborationCounts } from './corroboration.js';
import {
  MEMORY_SCHEMA_VERSION,
  MAX_CONTESTED_REASON,
  MIN_INDUCTIVE_SOURCES,
  cleanCitations,
  inductiveConfidenceCap,
  isMemoryLevel,
  isObserver,
  deriveMemorySummary,
  isMemoryInjectionPolicy,
  LEGACY_NEVER,
  isMemorySensitivity,
  isMemoryStatus,
  isMemoryVisible,
  resolveMemorySchema,
  type MemoryCitation,
  type MemoryInjectionPolicy,
  type MemoryLevel,
  type MemorySensitivity,
  type MemoryStatus,
  type MemoryVisibility,
  type ResolvedMemorySchema,
} from './memory-schema.js';

function assertDerivation(level: MemoryLevel | undefined, sources: string[] | undefined): void {
  if (level !== undefined && !isMemoryLevel(level)) throw new Error('Invalid memory level.');
  if (level === 'inductive' && new Set(sources ?? []).size < MIN_INDUCTIVE_SOURCES) {
    throw new Error(`An inductive memory needs at least ${MIN_INDUCTIVE_SOURCES} derived_from sources.`);
  }
}

export type MemoryType =
  | 'preference'
  | 'pattern'
  | 'context'
  | 'style'
  | 'decision';
export type Tier = 'global' | 'project';

export interface Memory extends ResolvedMemorySchema {
  id: string;
  type: MemoryType;
  tier: Tier;
  project: string;
  tags: string[];
  created: string;
  last_accessed: string;
  last_decayed: string;
  access_count: number;
  confidence: number;
  weight: number;
  content: string;
  filePath: string;
  title?: string;
  source?: 'manual' | 'extract';
  session_id?: string;
  derived_from?: string[];
}

export interface VaultConfig {
  vaultPath: string;
}

const TYPE_DIRS: MemoryType[] = [
  'preference',
  'pattern',
  'context',
  'style',
  'decision',
];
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

const CONFIG_PATH = join(homedir(), '.nexus', 'config.json');
const DEFAULT_VAULT_PATH = join(homedir(), 'obsidian', 'nexus');

function parseConfig(raw: string): VaultConfig {
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in ${CONFIG_PATH}. Repair the file before running nexus init.`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Expected a settings object in ${CONFIG_PATH}.`);
  }
  if (config.vaultPath !== undefined && (typeof config.vaultPath !== 'string' || !config.vaultPath.trim())) {
    throw new Error(`Expected a nonempty vaultPath in ${CONFIG_PATH}.`);
  }
  return { vaultPath: DEFAULT_VAULT_PATH, ...config };
}

export async function loadConfig(): Promise<VaultConfig> {
  // Background readers can fall back to defaults. Writers must surface errors.
  try {
    return parseConfig(await readFile(CONFIG_PATH, 'utf8'));
  } catch {
    return { vaultPath: DEFAULT_VAULT_PATH };
  }
}

export async function saveConfig(config: VaultConfig): Promise<void> {
  const file = await readSetupFile(CONFIG_PATH, 0o600);
  await installSetupFiles([{ file, contents: JSON.stringify(config, null, 2) }]);
}

/** Point the config at a vault while keeping every other setting (such as `dream`). */
export async function setVaultPath(vaultPath: string): Promise<void> {
  const file = await readSetupFile(CONFIG_PATH, 0o600);
  const config = parseConfig(file.contents ?? '{}');
  await installSetupFiles([{ file, contents: JSON.stringify({ ...config, vaultPath }, null, 2) }]);
}

export async function getVaultPath(): Promise<string> {
  const vaultPath = process.env.NEXUS_VAULT_PATH
    ? process.env.NEXUS_VAULT_PATH
    : (await loadConfig()).vaultPath.replace(/^~/, homedir());
  // Remember it so a mutation that never read the cache still stamps the vault.
  _stampVault = vaultPath;
  return vaultPath;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 50)
    .replace(/-$/, '');
}

export function generateId(): string {
  return randomUUID();
}

function memoryFilePath(
  vaultPath: string,
  type: MemoryType,
  id: string,
  tier: Tier,
  project: string,
  filename?: string,
): string {
  return join(tierDir(vaultPath, tier, project, type), `${filename ?? id}.md`);
}

function tierDir(
  vaultPath: string,
  tier: Tier,
  project: string,
  type: MemoryType,
): string {
  if (tier === 'project' && project) {
    return join(vaultPath, 'projects', slugify(project), TYPE_TO_SUBDIR[type]);
  }
  return join(vaultPath, 'global', TYPE_TO_SUBDIR[type]);
}

export async function ensureVaultStructure(vaultPath: string): Promise<void> {
  for (const type of TYPE_DIRS) {
    await mkdir(join(vaultPath, 'global', TYPE_TO_SUBDIR[type]), {
      recursive: true,
    });
  }
}

export async function initVault(requestedPath?: string, hookChanges: SetupChange[] = []): Promise<{
  vaultPath: string;
  created: boolean;
}> {
  const file = await readSetupFile(CONFIG_PATH, 0o600);
  const config = parseConfig(file.contents ?? '{}');
  const configuredPath = requestedPath ?? config.vaultPath;
  if (!configuredPath.trim()) throw new Error('Expected a nonempty vault path.');
  const vaultPath = configuredPath.replace(/^~/, homedir());
  const isNew = !existsSync(vaultPath);
  await ensureVaultStructure(vaultPath);
  const changes = [...hookChanges];
  if (file.contents === undefined || config.vaultPath !== configuredPath) {
    const contents = JSON.stringify({ ...config, vaultPath: configuredPath }, null, 2);
    changes.push({ file, contents });
  }
  await installSetupFiles(changes);
  return { vaultPath, created: isNew };
}

function now(): string {
  return new Date().toISOString();
}

const MEMORY_LOCK_TIMEOUT_MS = 5_000;
const MEMORY_LOCK_STALE_MS = 30_000;
const MIGRATION_LOCK_PATH = join('_migrations', 'apply.lock');

function memoryLockPath(vaultPath: string, id: string): string {
  const key = createHash('sha256').update(id).digest('hex');
  return join(vaultPath, '_locks', `${key}.lock`);
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function assertNoForeignMigrationLock(vaultPath: string): Promise<void> {
  try {
    const path = join(vaultPath, MIGRATION_LOCK_PATH);
    const raw = await readFile(path, 'utf-8');
    const ownerPid = Number.parseInt(raw.split('\n')[0], 10);
    if (ownerPid === process.pid) return;
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      try {
        process.kill(ownerPid, 0);
      } catch (processError) {
        if ((processError as NodeJS.ErrnoException).code === 'ESRCH') {
          await unlink(path).catch(() => {});
          return;
        }
      }
    }
    throw new Error('Memory writes are paused while an audit migration is applying or rolling back.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/** Serialize memory mutations across overlapping hook processes. */
export async function withMemoryLock<T>(
  vaultPath: string,
  id: string,
  operation: () => Promise<T>,
): Promise<T> {
  await assertNoForeignMigrationLock(vaultPath);
  const lockPath = memoryLockPath(vaultPath, id);
  await mkdir(dirname(lockPath), { recursive: true });
  const started = Date.now();

  while (true) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(`${process.pid}\n${now()}\n`, 'utf-8');
        // Close the race where a migration lock was acquired after the first
        // check but before this memory lock. The migration waits for existing
        // memory locks to drain before snapshotting.
        await assertNoForeignMigrationLock(vaultPath);
        return await operation();
      } finally {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

      // Recover only locks with a verifiably dead owner. A live operation may
      // legitimately hold the lock beyond the age threshold while indexing.
      try {
        const info = await stat(lockPath);
        let ownerPid = Number.NaN;
        try {
          ownerPid = Number.parseInt((await readFile(lockPath, 'utf-8')).split('\n')[0], 10);
        } catch {
          // A fresh lock can briefly be empty before its owner writes the PID.
        }
        let ownerDead = false;
        const hasValidOwner = Number.isInteger(ownerPid) && ownerPid > 0;
        if (hasValidOwner) {
          try {
            process.kill(ownerPid, 0);
          } catch (processError) {
            ownerDead = (processError as NodeJS.ErrnoException).code === 'ESRCH';
          }
        }
        const unverifiableAndStale = !hasValidOwner &&
          Date.now() - info.mtimeMs > MEMORY_LOCK_STALE_MS;
        if (ownerDead || unverifiableAndStale) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }

      if (Date.now() - started >= MEMORY_LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out waiting for memory lock: ${id}`);
      }
      await wait(20);
    }
  }
}

export async function withMemoryLocks<T>(
  vaultPath: string,
  ids: string[],
  operation: () => Promise<T>,
): Promise<T> {
  const ordered = [...new Set(ids)].sort();
  const acquire = async (index: number): Promise<T> => {
    if (index >= ordered.length) return operation();
    return withMemoryLock(vaultPath, ordered[index], () => acquire(index + 1));
  };
  return acquire(0);
}

/**
 * Deduplicate, trim, lowercase, and sort tags at the write path so newly saved
 * memories do not immediately trip the audit's tag-normalization detector.
 * The detector additionally drops generic singleton tags, which depends on
 * corpus-wide frequency and so cannot be replicated here.
 */
export function normalizeMemoryTags(tags: readonly string[] | undefined): string[] {
  if (!tags?.length) return [];
  const normalized = tags
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim().toLowerCase().replace(/\s+/g, '-'))
    .filter(Boolean);
  return [...new Set(normalized)].sort();
}

export async function saveMemory(params: {
  content: string;
  type: MemoryType;
  tier?: Tier;
  project?: string;
  tags?: string[];
  id?: string;
  weight?: number;
  confidence?: number;
  title?: string;
  source?: 'manual' | 'extract';
  session_id?: string;
  derived_from?: string[];
  canonical_project_id?: string;
  summary?: string;
  status?: MemoryStatus;
  supersedes?: string[];
  observed_at?: string;
  valid_from?: string;
  expires_at?: string;
  evidence_refs?: string[];
  citations?: MemoryCitation[];
  level?: MemoryLevel;
  /** Writer identity, `<harness>:<channel>`. */
  observer?: string;
  sensitivity?: MemorySensitivity;
  injection_policy?: MemoryInjectionPolicy;
  // 'suppress' lets reflect.ts emit its own targeted events instead of 'created'.
  provenance?: 'created' | 'suppress';
  /** Why a record saved as `contested` is contested. */
  contested_reason?: string;
  /** Lifecycle op that caused the save, recorded on the provenance event. */
  op_id?: string;
}): Promise<Memory> {
  if (!TYPE_DIRS.includes(params.type)) throw new Error('Invalid memory type.');
  assertStorableContent(params.content);
  assertDerivation(params.level, params.derived_from);
  if (params.tier !== undefined && !['global', 'project'].includes(params.tier)) {
    throw new Error('Invalid memory tier.');
  }
  const weight = finiteNumber(params.weight, 0.5);
  const confidence = params.level === 'inductive'
    ? Math.min(finiteNumber(params.confidence, 1), inductiveConfidenceCap(params.derived_from?.length ?? 0))
    : finiteNumber(params.confidence, 1);
  const vaultPath = await getVaultPath();
  const tier = params.tier ?? 'global';
  const project = tier === 'project'
    ? (params.project ?? params.canonical_project_id ?? '')
    : '';
  if (tier === 'project' && !normalizeProjectId(params.canonical_project_id ?? project)) {
    throw new Error('Project memories require a project or canonical project ID.');
  }
  if (params.status !== undefined && !isMemoryStatus(params.status)) {
    throw new Error('Invalid memory status.');
  }
  if (params.sensitivity !== undefined && !isMemorySensitivity(params.sensitivity)) {
    throw new Error('Invalid memory sensitivity.');
  }
  if (params.injection_policy !== undefined) assertWritableInjectionPolicy(params.injection_policy);
  for (const [field, value] of [
    ['observed_at', params.observed_at],
    ['valid_from', params.valid_from],
    ['expires_at', params.expires_at],
  ] as const) {
    if (value !== undefined && !Number.isFinite(Date.parse(value))) {
      throw new Error(`${field} must be a valid timestamp.`);
    }
  }
  if (
    params.valid_from &&
    params.expires_at &&
    Date.parse(params.expires_at) <= Date.parse(params.valid_from)
  ) {
    throw new Error('expires_at must be after valid_from.');
  }
  await mkdir(tierDir(vaultPath, tier, project, params.type), {
    recursive: true,
  });

  const id = params.id ?? generateId();
  const filename = params.title
    ? `${slugify(params.title)}-${id.slice(0, 8)}`
    : id;
  const ts = now();
  const schema = resolveMemorySchema({
    schema_version: MEMORY_SCHEMA_VERSION,
    canonical_project_id: params.canonical_project_id,
    summary: params.summary,
    status: params.status,
    supersedes: params.supersedes,
    observed_at: params.observed_at,
    valid_from: params.valid_from,
    expires_at: params.expires_at,
    evidence_refs: params.evidence_refs,
    citations: params.citations,
    // A memory is confirmed by the conversation that created it.
    last_validated: ts,
    level: params.level,
    observer: params.observer,
    sensitivity: params.sensitivity,
    injection_policy: params.injection_policy,
    contested_reason: params.contested_reason,
  }, {
    content: params.content,
    project,
    created: ts,
  });

  const normalizedTags = normalizeMemoryTags(params.tags);

  const frontmatter: Record<string, unknown> = {
    id,
    type: params.type,
    tier,
    project,
    tags: normalizedTags,
    created: ts,
    last_accessed: ts,
    last_decayed: ts,
    access_count: 0,
    confidence,
    weight,
    ...schema,
  };
  if (params.title) frontmatter.title = params.title;
  if (params.source) frontmatter.source = params.source;
  if (params.session_id) frontmatter.session_id = params.session_id;
  if (params.derived_from?.length) frontmatter.derived_from = params.derived_from;

  const filePath = memoryFilePath(
    vaultPath,
    params.type,
    id,
    tier,
    project,
    filename,
  );
  const memory: Memory = {
    id,
    type: params.type,
    tier,
    project,
    tags: normalizedTags,
    created: ts,
    last_accessed: ts,
    last_decayed: ts,
    access_count: 0,
    confidence,
    weight,
    content: params.content.trim(),
    filePath,
    ...schema,
    ...(params.title ? { title: params.title } : {}),
    ...(params.source ? { source: params.source } : {}),
    ...(params.session_id ? { session_id: params.session_id } : {}),
    ...(params.derived_from?.length ? { derived_from: params.derived_from } : {}),
  };
  const create = async () => {
    // Imports and migrations can supply IDs. Refuse to create a second file
    // for an existing logical memory; callers must use updateMemory instead.
    if (params.id && await findMemoryByIdUncached(vaultPath, id)) {
      throw new Error(`Memory already exists: ${id}`);
    }
    await guardAgainstTombstone(vaultPath, {
      content: params.content,
      scope: tombstoneScope(tier, memory.canonical_project_id),
      source: params.source,
      level: params.level,
      observedAt: params.observed_at,
    });
    await writeMemoryFile(filePath, '\n' + params.content.trim(), frontmatter);
    await upsertMemoryEmbeddings(vaultPath, memory).catch(() => {});
    if ((params.provenance ?? 'created') === 'created') {
      await logEvent(vaultPath, {
        ts,
        memory_id: id,
        event: 'created',
        ...(params.op_id ? { op_id: params.op_id } : {}),
        ...(params.source ? { source: params.source } : {}),
        ...(params.session_id ? { session_id: params.session_id } : {}),
        ...(memory.observer ? { observer: memory.observer } : {}),
        ...(memory.evidence_refs.length ? { evidence_refs: memory.evidence_refs } : {}),
      }).catch(() => {});
    }
  };
  await withMemoryLock(vaultPath, id, create);
  invalidateCache();
  return memory;
}

// Auto-reinforcement constants
// Boost weight when a memory resurfaces after a significant idle gap AND has
// an established access history. The history floor filters vacation-return noise:
// a memory that's only been seen twice shouldn't self-reinforce just because
// time passed. The cap prevents pinning at max weight indefinitely.
const REINFORCE_BOOST = 0.01;
const REINFORCE_GAP_HOURS = 48; // must have been idle for 2+ days
const REINFORCE_MIN_ACCESSES = 5; // must have an established access history
const REINFORCE_WEIGHT_CAP = 0.85;
const BODY_MATCH_CAP = 3;
const ID_TITLE_BOOST = 4;
const TAG_EXACT_BOOST = 12;
const TAG_SUBSTRING_BOOST = 4;
const TYPE_MATCH_BOOST = 2;
const RELATIVE_FLOOR = 0.25;
const STOP_WORDS = new Set(['a', 'an', 'and', 'are', 'do', 'does', 'for', 'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'the', 'to', 'what', 'who']);

export function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function finiteDateMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== 'string' || !value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function frontmatterDate(value: unknown, fallback = ''): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  return typeof value === 'string' && value ? value : fallback;
}

function frontmatterTags(value: unknown): string[] {
  const tags = Array.isArray(value)
    ? value.filter((tag): tag is string => typeof tag === 'string')
    : typeof value === 'string'
      ? value.split(',')
      : [];
  return tags.map((tag) => tag.trim()).filter(Boolean);
}

function sanitizeFrontmatter(data: Record<string, unknown>): void {
  data.weight = finiteNumber(data.weight, 0.5);
  data.confidence = finiteNumber(data.confidence, 1);
  data.access_count = finiteNumber(data.access_count, 0);
}

export async function writeMemoryFile(filePath: string, content: string, data: Record<string, unknown>): Promise<void> {
  sanitizeFrontmatter(data);
  await mkdir(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporaryPath, matter.stringify(content, data), 'utf-8');
    await rename(temporaryPath, filePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

/** Writers accept only the current policies. The retired `never` value is rejected with guidance. */
function assertWritableInjectionPolicy(value: unknown, label = 'memory '): void {
  if (value === LEGACY_NEVER) {
    throw new Error(`Injection policy "never" is retired. Use "on_request" instead.`);
  }
  if (!isMemoryInjectionPolicy(value)) throw new Error(`Invalid ${label}injection policy.`);
}

export interface TouchOptions {
  /** The injection was confirmed against the code (all citations resolve). */
  validated?: boolean;
}

export async function touchMemory(m: Memory, opts: TouchOptions = {}): Promise<void> {
  try {
    const vaultPath = await getVaultPath();
    await withMemoryLock(vaultPath, m.id, async () => {
      let reinforcement: { from: number; to: number } | undefined;
      // Re-read under the lock. If another operation already deleted this
      // memory, returning here prevents a late touch from recreating it.
      const raw = await readFile(m.filePath, 'utf-8');
      const current = parseMemoryFile(m.filePath, raw);
      if (current.id !== m.id) return;
      const parsed = matter(raw);
      const prevValidated = parsed.data.last_validated as string | undefined;
      const prevCount = finiteNumber(parsed.data.access_count, 0);

      parsed.data.last_accessed = now();
      parsed.data.access_count = prevCount + 1;
      if (opts.validated) parsed.data.last_validated = now();

      // Reinforcement rewards confirmed use, not mere retrieval: an injection
      // reinforces only when its citations validated it. Decisions are
      // permanent and exempt from reinforcement (and decay).
      if (opts.validated && current.type !== 'decision') {
        const prevValidatedMs = finiteDateMs(prevValidated);
        const hoursSinceLast = prevValidatedMs !== null
          ? (Date.now() - prevValidatedMs) / 3600000
          : Infinity;
        if (
          hoursSinceLast > REINFORCE_GAP_HOURS &&
          prevCount >= REINFORCE_MIN_ACCESSES
        ) {
          const prevWeight = finiteNumber(parsed.data.weight, 0.5);
          const newWeight = Math.min(
            REINFORCE_WEIGHT_CAP,
            Math.round((prevWeight + REINFORCE_BOOST) * 10000) / 10000,
          );
          parsed.data.weight = newWeight;
          reinforcement = { from: prevWeight, to: newWeight };
        }
      }

      await writeMemoryFile(current.filePath, parsed.content, parsed.data);
      invalidateCache();
      if (reinforcement) {
        await logEvent(vaultPath, {
          ts: now(),
          memory_id: m.id,
          event: 'reinforced',
          from: reinforcement.from,
          to: reinforcement.to,
        }).catch(() => {});
      }
    });
  } catch {
    // non-fatal
  }
}

export function parseMemoryFile(
  filePath: string,
  raw: string,
  fallbackId?: string,
): Memory {
  const parsed = matter(raw);
  const d = parsed.data;
  const content = parsed.content.trim();
  const parentDir = dirname(filePath);
  const typeDir = basename(parentDir);
  const scopeDir = dirname(parentDir);
  const scopeName = basename(scopeDir);
  const inferredType = SUBDIR_TO_TYPE.get(typeDir);
  const inferredTier: Tier = scopeName === 'global' ? 'global' : 'project';
  const inferredProject = inferredTier === 'project' && basename(dirname(scopeDir)) === 'projects'
    ? scopeName
    : '';
  const project = typeof d.project === 'string' && d.project
    ? d.project
    : inferredProject;
  const created = frontmatterDate(d.created);
  const schema = resolveMemorySchema(d, { content, project, created });
  return {
    id: d.id || fallbackId || filePath.replace(/.*\//, '').replace('.md', ''),
    type: TYPE_DIRS.includes(d.type as MemoryType)
      ? d.type as MemoryType
      : inferredType ?? 'preference',
    tier: ['global', 'project'].includes(d.tier as string)
      ? d.tier as Tier
      : inferredTier,
    project,
    tags: frontmatterTags(d.tags),
    created,
    last_accessed: frontmatterDate(d.last_accessed, created),
    last_decayed: frontmatterDate(d.last_decayed, created),
    access_count: finiteNumber(d.access_count, 0),
    confidence: finiteNumber(d.confidence, 1.0),
    weight: finiteNumber(d.weight, 0.5),
    content,
    filePath,
    ...schema,
    ...(d.title ? { title: d.title as string } : {}),
    ...(d.source ? { source: d.source as 'manual' | 'extract' } : {}),
    ...(d.session_id ? { session_id: d.session_id as string } : {}),
    ...(Array.isArray(d.derived_from) ? { derived_from: d.derived_from as string[] } : {}),
  };
}

export function resolveIndexedMemoryPath(vaultPath: string, filePath: string): string | null {
  const indexedPath = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(vaultPath, filePath);
  const relativePath = relative(resolve(vaultPath), indexedPath);
  const parts = relativePath.split(sep);
  const canonical = relativePath !== '' &&
    relativePath !== '..' &&
    !relativePath.startsWith(`..${sep}`) &&
    (
      (parts[0] === 'global' && parts.length === 3 && SUBDIR_TO_TYPE.has(parts[1])) ||
      (parts[0] === 'projects' && parts.length === 4 && SUBDIR_TO_TYPE.has(parts[2]))
    ) &&
    indexedPath.endsWith('.md');
  return canonical ? indexedPath : null;
}

async function findMemoryByIdUncached(
  vaultPath: string,
  id: string,
): Promise<Memory | null> {
  // Fast path: LanceDB has filePath indexed
  let filePath: string | null = null;
  try {
    filePath = await lookupById(vaultPath, id);
  } catch {
    // The vector index is an optimization and may be absent, rebuilding, or
    // stale. Disk remains the source of truth.
  }
  if (filePath) {
    const indexedPath = resolveIndexedMemoryPath(vaultPath, filePath);
    try {
      if (!indexedPath) throw new Error('Indexed memory path is outside the active vault.');
      const raw = await readFile(indexedPath, 'utf-8');
      // No fallback ID here: the index is only a hint, so identity must come
      // from the file's own frontmatter. Backfilling the looked-up ID would
      // make a stale row pointing at an ID-less file match unconditionally,
      // and callers such as delete and prune would then unlink the wrong file.
      const memory = parseMemoryFile(indexedPath, raw);
      if (memory.id === id) return memory;
    } catch {
      // file missing or corrupted — fall through to scan
    }
  }

  // Bypass the cache so mutations always observe the current on-disk state,
  // including changes made by another Nexus process.
  for (const candidate of await listCanonicalMemoryFiles(vaultPath)) {
    try {
      const raw = await readFile(candidate, 'utf-8');
      const memory = parseMemoryFile(candidate, raw);
      if (memory.id === id) return memory;
    } catch {
      // Skip malformed files.
    }
  }
  return null;
}

/** Read a memory without changing its access metadata. */
export async function getMemory(id: string): Promise<Memory | null> {
  const vaultPath = await getVaultPath();
  return findMemoryByIdUncached(vaultPath, id);
}

/**
 * Delete a memory. Under the memory lock this writes a full before-image and a
 * tombstone (N7, D2 and D3) before the file is removed, and journals the op.
 * `reason` and `evidence` are optional so older callers keep working.
 */
export async function deleteMemory(
  id: string,
  opts: {
    reason?: string;
    evidence?: string[];
    /** Stable op id from the lifecycle module. Defaults to a fresh one. */
    opId?: string;
    /** Skip the tombstone, for a merge: the claim lives on in the merged record. */
    tombstone?: boolean;
    /** The caller already holds this memory's lock. */
    lockHeld?: boolean;
    /** Drop the delete if the memory changed since it was proposed. */
    expectRevision?: string;
  } = {},
): Promise<boolean> {
  const vaultPath = await getVaultPath();
  const locked = <T>(operation: () => Promise<T>) =>
    opts.lockHeld ? operation() : withMemoryLock(vaultPath, id, operation);
  const deleted = await locked(async () => {
    const memory = await findMemoryByIdUncached(vaultPath, id);
    if (!memory) return false;
    assertRevision(memory, opts.expectRevision);
    const opId = opts.opId ?? newOpId();
    const ts = now();
    const scope = tombstoneScope(memory.tier, memory.canonical_project_id);
    const hash = claimHash(memory.content);
    const reason = opts.reason?.trim() || 'unspecified';
    const evidence = opts.evidence ?? [];
    const raw = await readFile(memory.filePath, 'utf-8');
    // Recoverable state first, destructive step last. A crash between the
    // journal entry and the unlink leaves a `started` op that recovery resolves.
    await writeBeforeImage(vaultPath, {
      op_id: opId,
      memory_id: id,
      ts,
      scope,
      claim_hash: hash,
      rel_path: relative(vaultPath, memory.filePath),
      raw,
    });
    if (opts.tombstone !== false) {
      await writeTombstone(vaultPath, {
        claim_hash: hash,
        scope,
        reason,
        evidence_refs: evidence,
        ts,
        op_id: opId,
        memory_id: id,
      });
    }
    await logLifecycleOp(vaultPath, {
      ts, op_id: opId, action: 'delete', status: 'started', memory_id: id,
      reason, evidence_refs: evidence, scope, claim_hash: hash,
    });
    await unlink(memory.filePath);
    invalidateCache();
    await removeEmbedding(vaultPath, id).catch(() => {});
    await logEvent(vaultPath, {
      ts: now(),
      memory_id: id,
      event: 'deleted',
      op_id: opId,
      ...(evidence.length ? { evidence_refs: evidence } : {}),
    }).catch(() => {});
    await logLifecycleOp(vaultPath, {
      ts: now(), op_id: opId, action: 'delete', status: 'applied', memory_id: id,
      reason, evidence_refs: evidence, scope, claim_hash: hash,
    });
    return true;
  });
  return deleted;
}

export interface MemoryUpdatePatch {
  content?: string;
  tags?: string[];
  weight?: number;
  confidence?: number;
  derived_from?: string[];
  summary?: string;
  status?: MemoryStatus;
  observed_at?: string;
  valid_from?: string;
  expires_at?: string;
  evidence_refs?: string[];
  /** Replaces all citations; an empty array removes them. */
  citations?: MemoryCitation[];
  /** Only ever moves forward; an older value than the stored one is ignored. */
  last_validated?: string;
  level?: MemoryLevel;
  sensitivity?: MemorySensitivity;
  injection_policy?: MemoryInjectionPolicy;
  /** Why the memory is contested. Only kept while the status is `contested`. */
  contested_reason?: string;
}

/** Canonical metadata materialized by the reviewed P2 migration workflow. */
export interface MemoryRepairPatch {
  id: string;
  type: MemoryType;
  tier: Tier;
  project: string;
  canonical_project_id: string;
  tags: string[];
  created: string;
  last_accessed: string;
  last_decayed: string;
  access_count: number;
  confidence: number;
  weight: number;
  schema_version: number;
  summary: string;
  status: MemoryStatus;
  supersedes: string[];
  observed_at: string;
  valid_from?: string;
  expires_at?: string;
  evidence_refs: string[];
  sensitivity: MemorySensitivity;
  injection_policy: MemoryInjectionPolicy;
}

/**
 * Materialize a complete canonical metadata record without changing physical
 * location. This path is intentionally separate from ordinary user updates;
 * it exists for reviewed, fingerprinted audit plans repairing legacy files.
 */
export async function repairMemoryMetadata(
  lookupId: string,
  patch: MemoryRepairPatch,
): Promise<Memory | null> {
  if (patch.id !== lookupId) throw new Error('Metadata repair cannot change a memory ID.');
  if (!TYPE_DIRS.includes(patch.type)) throw new Error('Invalid repair memory type.');
  if (!['global', 'project'].includes(patch.tier)) throw new Error('Invalid repair memory tier.');
  if (patch.tier === 'project' && !normalizeProjectId(patch.canonical_project_id || patch.project)) {
    throw new Error('Project metadata repair requires a canonical project ID.');
  }
  if (!isMemoryStatus(patch.status)) throw new Error('Invalid repair memory status.');
  if (!isMemorySensitivity(patch.sensitivity)) throw new Error('Invalid repair memory sensitivity.');
  assertWritableInjectionPolicy(patch.injection_policy, 'repair ');
  for (const [field, value] of [
    ['created', patch.created],
    ['last_accessed', patch.last_accessed],
    ['last_decayed', patch.last_decayed],
    ['observed_at', patch.observed_at],
    ['valid_from', patch.valid_from],
    ['expires_at', patch.expires_at],
  ] as const) {
    if (value !== undefined && value !== '' && !Number.isFinite(Date.parse(value))) {
      throw new Error(`${field} must be a valid timestamp.`);
    }
  }
  if (
    !Number.isFinite(patch.weight) || patch.weight < 0 || patch.weight > 1 ||
    !Number.isFinite(patch.confidence) || patch.confidence < 0 || patch.confidence > 1 ||
    !Number.isFinite(patch.access_count) || patch.access_count < 0
  ) {
    throw new Error('Repair numeric fields must be finite and within their valid ranges.');
  }
  const vaultPath = await getVaultPath();
  const updated = await withMemoryLock(vaultPath, lookupId, async () => {
    const memory = await findMemoryByIdUncached(vaultPath, lookupId);
    if (!memory) return null;
    const raw = await readFile(memory.filePath, 'utf-8');
    const document = matter(raw);
    const fields: Array<keyof MemoryRepairPatch> = [
      'id',
      'type',
      'tier',
      'project',
      'canonical_project_id',
      'tags',
      'created',
      'last_accessed',
      'last_decayed',
      'access_count',
      'confidence',
      'weight',
      'schema_version',
      'summary',
      'status',
      'supersedes',
      'observed_at',
      'evidence_refs',
      'sensitivity',
      'injection_policy',
    ];
    for (const field of fields) document.data[field] = patch[field];
    for (const field of ['valid_from', 'expires_at'] as const) {
      if (patch[field]) document.data[field] = patch[field];
      else delete document.data[field];
    }
    await writeMemoryFile(memory.filePath, document.content, document.data);
    invalidateCache();
    const repaired = parseMemoryFile(memory.filePath, matter.stringify(document.content, document.data), lookupId);
    await logEvent(vaultPath, {
      ts: now(),
      memory_id: lookupId,
      event: 'edited',
      fields: ['schema_version', 'type', 'tier', 'project', 'canonical_project_id', 'summary'],
    }).catch(() => {});
    return repaired;
  });
  return updated;
}

export async function updateMemory(
  id: string,
  patch: MemoryUpdatePatch,
  opts: {
    source?: ProvenanceEvent['source'];
    sessionId?: string;
    evidenceRefs?: string[];
    observer?: string;
    /** Lifecycle op that caused the edit, recorded on the provenance event. */
    opId?: string;
    /** The caller already holds this memory's lock. */
    lockHeld?: boolean;
    /** Drop the edit if the memory changed since it was proposed. */
    expectRevision?: string;
  } = {},
): Promise<Memory | null> {
  if (patch.content !== undefined) assertStorableContent(patch.content);
  if (opts.observer !== undefined && !isObserver(opts.observer)) throw new Error('Invalid observer.');
  if (patch.status === 'superseded') {
    throw new Error('Use supersedeMemory() to update both sides of a supersession.');
  }
  if (patch.status !== undefined && !isMemoryStatus(patch.status)) {
    throw new Error('Invalid memory status.');
  }
  if (patch.sensitivity !== undefined && !isMemorySensitivity(patch.sensitivity)) {
    throw new Error('Invalid memory sensitivity.');
  }
  if (patch.injection_policy !== undefined) assertWritableInjectionPolicy(patch.injection_policy);
  for (const [field, value] of [
    ['observed_at', patch.observed_at],
    ['valid_from', patch.valid_from],
    ['expires_at', patch.expires_at],
  ] as const) {
    if (value !== undefined && value !== '' && !Number.isFinite(Date.parse(value))) {
      throw new Error(`${field} must be a valid timestamp.`);
    }
  }
  const vaultPath = await getVaultPath();
  const locked = <T>(operation: () => Promise<T>) =>
    opts.lockHeld ? operation() : withMemoryLock(vaultPath, id, operation);
  const updated = await locked(async () => {
    let refreshedDerivedSummary = false;
    const memory = await findMemoryByIdUncached(vaultPath, id);
    if (!memory) return null;
    assertRevision(memory, opts.expectRevision);
    if (patch.content !== undefined) {
      await guardAgainstTombstone(vaultPath, {
        content: patch.content,
        scope: tombstoneScope(memory.tier, memory.canonical_project_id),
        source: opts.source,
        level: patch.level ?? memory.level,
        observedAt: patch.observed_at,
      });
    }
    const raw = await readFile(memory.filePath, 'utf-8');
    const parsed = matter(raw);

    if (patch.tags !== undefined) parsed.data.tags = normalizeMemoryTags(patch.tags);
    if (patch.weight !== undefined) parsed.data.weight = patch.weight;
    if (patch.confidence !== undefined) parsed.data.confidence = patch.confidence;
    if (patch.level !== undefined || patch.derived_from !== undefined || patch.confidence !== undefined) {
      const level = patch.level ?? (isMemoryLevel(parsed.data.level) ? parsed.data.level : undefined);
      const sources = patch.derived_from
        ?? (Array.isArray(parsed.data.derived_from) ? parsed.data.derived_from as string[] : []);
      assertDerivation(level, sources);
      if (patch.level !== undefined) parsed.data.level = patch.level;
      if (level === 'inductive') {
        parsed.data.confidence = Math.min(
          finiteNumber(patch.confidence ?? parsed.data.confidence, 1),
          inductiveConfidenceCap(sources.length),
        );
      }
    }
    if (patch.derived_from !== undefined) {
      parsed.data.derived_from = patch.derived_from;
    }
    if (patch.summary !== undefined) parsed.data.summary = patch.summary.trim();
    if (
      patch.content !== undefined &&
      patch.summary === undefined &&
      (
        parsed.data.summary === undefined ||
        parsed.data.summary === deriveMemorySummary(parsed.content.trim())
      )
    ) {
      parsed.data.summary = deriveMemorySummary(patch.content);
      refreshedDerivedSummary = true;
    }
    if (patch.status !== undefined) parsed.data.status = patch.status;
    if (patch.status !== undefined && patch.status !== 'contested') delete parsed.data.contested_reason;
    if (patch.contested_reason !== undefined && (patch.status ?? memory.status) === 'contested') {
      const reason = patch.contested_reason.trim().slice(0, MAX_CONTESTED_REASON);
      if (reason) parsed.data.contested_reason = reason;
      else delete parsed.data.contested_reason;
    }
    if (patch.observed_at !== undefined) parsed.data.observed_at = patch.observed_at;
    if (patch.valid_from !== undefined) {
      if (patch.valid_from) parsed.data.valid_from = patch.valid_from;
      else delete parsed.data.valid_from;
    }
    if (patch.expires_at !== undefined) {
      if (patch.expires_at) parsed.data.expires_at = patch.expires_at;
      else delete parsed.data.expires_at;
    }
    if (patch.evidence_refs !== undefined) parsed.data.evidence_refs = patch.evidence_refs;
    if (opts.observer) parsed.data.updated_by = opts.observer;
    if (patch.last_validated !== undefined) {
      const next = finiteDateMs(patch.last_validated);
      const current = finiteDateMs(parsed.data.last_validated);
      if (next === null) throw new Error('last_validated must be a valid timestamp.');
      if (current === null || next > current) parsed.data.last_validated = patch.last_validated;
    }
    if (patch.citations !== undefined) {
      const citations = cleanCitations(patch.citations);
      if (citations.length) parsed.data.citations = citations;
      else delete parsed.data.citations;
    }
    if (patch.sensitivity !== undefined) parsed.data.sensitivity = patch.sensitivity;
    if (patch.injection_policy !== undefined) {
      parsed.data.injection_policy = patch.injection_policy;
    }
    if (
      patch.summary !== undefined ||
      refreshedDerivedSummary ||
      patch.status !== undefined ||
      patch.observed_at !== undefined ||
      patch.valid_from !== undefined ||
      patch.expires_at !== undefined ||
      patch.evidence_refs !== undefined ||
      patch.citations !== undefined ||
      patch.last_validated !== undefined ||
      patch.level !== undefined ||
      patch.sensitivity !== undefined ||
      patch.injection_policy !== undefined ||
      patch.contested_reason !== undefined
    ) {
      parsed.data.schema_version = MEMORY_SCHEMA_VERSION;
    }

    const newContent =
      patch.content !== undefined ? patch.content : parsed.content.trim();
    await writeMemoryFile(
      memory.filePath,
      '\n' + newContent.trim(),
      parsed.data,
    );
    invalidateCache();
    const result = parseMemoryFile(
      memory.filePath,
      matter.stringify('\n' + newContent.trim(), parsed.data),
      id,
    );
    // Keep derived index/provenance writes inside the memory lock so a
    // migration cannot snapshot between the canonical write and its side effects.
    if (
      patch.content !== undefined ||
      patch.tags !== undefined ||
      patch.derived_from !== undefined ||
      patch.summary !== undefined ||
      patch.status !== undefined ||
      patch.valid_from !== undefined ||
      patch.expires_at !== undefined ||
      patch.sensitivity !== undefined ||
      patch.injection_policy !== undefined
    ) {
      await upsertMemoryEmbeddings(vaultPath, result).catch(() => {});
    }
    const changedFields = (
      [
        'content',
        'tags',
        'weight',
        'confidence',
        'derived_from',
        'summary',
        'status',
        'observed_at',
        'valid_from',
        'expires_at',
        'evidence_refs',
        'citations',
        'last_validated',
        'level',
        'sensitivity',
        'injection_policy',
        'contested_reason',
      ] as const
    ).filter((field) => patch[field] !== undefined);
    if (refreshedDerivedSummary && !changedFields.includes('summary')) changedFields.push('summary');
    if (changedFields.length) {
      await logEvent(vaultPath, {
        ts: now(),
        memory_id: id,
        event: 'edited',
        fields: changedFields,
        ...(opts.opId ? { op_id: opts.opId } : {}),
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
        ...(opts.observer ? { observer: opts.observer } : {}),
        ...(opts.evidenceRefs?.length ? { evidence_refs: opts.evidenceRefs } : {}),
      }).catch(() => {});
    }
    return result;
  });
  return updated;
}

export interface MemoryMovePatch {
  type?: MemoryType;
  tier?: Tier;
  project?: string;
  canonical_project_id?: string;
}

function memoryScope(memory: Pick<Memory, 'tier' | 'canonical_project_id'>): string {
  return memory.tier === 'global'
    ? 'global'
    : `project/${memory.canonical_project_id}`;
}

/** Move the fields that determine physical storage through one explicit path. */
export async function moveMemory(
  id: string,
  patch: MemoryMovePatch,
): Promise<Memory | null> {
  if (patch.type !== undefined && !TYPE_DIRS.includes(patch.type)) {
    throw new Error('Invalid memory type.');
  }
  if (patch.tier !== undefined && !['global', 'project'].includes(patch.tier)) {
    throw new Error('Invalid memory tier.');
  }
  const vaultPath = await getVaultPath();
  const moved = await withMemoryLock(vaultPath, id, async () => {
    const current = await findMemoryByIdUncached(vaultPath, id);
    if (!current) return null;

    const nextType = patch.type ?? current.type;
    const nextTier = patch.tier ?? current.tier;
    const nextProject = nextTier === 'global' ? '' : (patch.project ?? current.project);
    const nextCanonicalProject = nextTier === 'global'
      ? ''
      : normalizeProjectId(patch.canonical_project_id ?? nextProject);
    if (nextTier === 'project' && (!nextProject || !nextCanonicalProject)) {
      throw new Error('Project memories require a project and canonical project ID.');
    }

    const raw = await readFile(current.filePath, 'utf-8');
    const document = matter(raw);
    document.data.schema_version = MEMORY_SCHEMA_VERSION;
    document.data.type = nextType;
    document.data.tier = nextTier;
    document.data.project = nextProject;
    document.data.canonical_project_id = nextCanonicalProject;

    const destinationPath = join(
      tierDir(vaultPath, nextTier, nextProject, nextType),
      basename(current.filePath),
    );
    if (destinationPath !== current.filePath && existsSync(destinationPath)) {
      throw new Error(`Move destination already exists: ${destinationPath}`);
    }

    await writeMemoryFile(current.filePath, document.content, document.data);
    if (destinationPath !== current.filePath) {
      await mkdir(dirname(destinationPath), { recursive: true });
      try {
        await rename(current.filePath, destinationPath);
      } catch (error) {
        await writeMemoryFile(current.filePath, matter(raw).content, matter(raw).data)
          .catch(() => {});
        throw error;
      }
    }
    invalidateCache();
    const after = parseMemoryFile(
      destinationPath,
      matter.stringify(document.content, document.data),
      id,
    );
    await upsertMemoryEmbeddings(vaultPath, after).catch(() => {});
    await logEvent(vaultPath, {
      ts: now(),
      memory_id: id,
      event: 'moved',
      fields: ['type', 'tier', 'project', 'canonical_project_id'],
      from_scope: memoryScope(current),
      to_scope: memoryScope(after),
    }).catch(() => {});
    return after;
  });
  return moved;
}

export interface SupersessionResult {
  predecessor: Memory;
  successor: Memory;
  changed: boolean;
}

/**
 * Link a successor and predecessor under stable multi-memory locks. Both files
 * are validated before either write; a second-write failure restores the first.
 */
export async function supersedeMemory(
  predecessorId: string,
  successorId: string,
  opts: {
    evidenceRefs?: string[];
    sessionId?: string;
    opId?: string;
    /** Drop the supersession if either memory changed since it was proposed. */
    expectRevisions?: { predecessor?: string; successor?: string };
  } = {},
): Promise<SupersessionResult | null> {
  if (predecessorId === successorId) {
    throw new Error('A memory cannot supersede itself.');
  }
  const vaultPath = await getVaultPath();
  const result = await withMemoryLocks(vaultPath, [predecessorId, successorId], async () => {
    const predecessor = await findMemoryByIdUncached(vaultPath, predecessorId);
    const successor = await findMemoryByIdUncached(vaultPath, successorId);
    if (!predecessor || !successor) return null;
    const alreadyLinked = predecessor.status === 'superseded' && successor.supersedes.includes(predecessorId);
    if (!alreadyLinked) {
      assertRevision(predecessor, opts.expectRevisions?.predecessor);
      assertRevision(successor, opts.expectRevisions?.successor);
    }
    if (memoryScope(predecessor) !== memoryScope(successor)) {
      throw new Error('Supersession cannot cross memory scopes.');
    }
    if (successor.status !== 'active') {
      throw new Error('A supersession successor must be active.');
    }
    if (
      predecessor.status === 'superseded' &&
      successor.supersedes.includes(predecessorId)
    ) {
      return { predecessor, successor, changed: false };
    }
    if (predecessor.status !== 'active' && predecessor.status !== 'contested') {
      throw new Error(`Cannot supersede a ${predecessor.status} memory.`);
    }

    const predecessorRaw = await readFile(predecessor.filePath, 'utf-8');
    const successorRaw = await readFile(successor.filePath, 'utf-8');
    const predecessorDocument = matter(predecessorRaw);
    const successorDocument = matter(successorRaw);
    const evidenceRefs = [...new Set(opts.evidenceRefs ?? [])];

    predecessorDocument.data.schema_version = MEMORY_SCHEMA_VERSION;
    predecessorDocument.data.status = 'superseded';
    predecessorDocument.data.evidence_refs = [
      ...new Set([...predecessor.evidence_refs, ...evidenceRefs]),
    ];
    successorDocument.data.schema_version = MEMORY_SCHEMA_VERSION;
    successorDocument.data.supersedes = [
      ...new Set([...successor.supersedes, predecessorId]),
    ];
    successorDocument.data.evidence_refs = [
      ...new Set([...successor.evidence_refs, ...evidenceRefs]),
    ];

    await writeMemoryFile(
      successor.filePath,
      successorDocument.content,
      successorDocument.data,
    );
    try {
      await writeMemoryFile(
        predecessor.filePath,
        predecessorDocument.content,
        predecessorDocument.data,
      );
    } catch (error) {
      const original = matter(successorRaw);
      await writeMemoryFile(successor.filePath, original.content, original.data).catch(() => {});
      throw error;
    }

    invalidateCache();
    const result = {
      predecessor: parseMemoryFile(
        predecessor.filePath,
        matter.stringify(predecessorDocument.content, predecessorDocument.data),
        predecessorId,
      ),
      successor: parseMemoryFile(
        successor.filePath,
        matter.stringify(successorDocument.content, successorDocument.data),
        successorId,
      ),
      changed: true,
    };
    await removeEmbedding(vaultPath, predecessorId).catch(() => {});
    await upsertMemoryEmbeddings(vaultPath, result.successor).catch(() => {});
    await logEvent(vaultPath, {
      ts: now(),
      memory_id: predecessorId,
      event: 'superseded',
      ...(opts.opId ? { op_id: opts.opId } : {}),
      related_memory_id: successorId,
      evidence_refs: opts.evidenceRefs ?? [],
      ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
    }).catch(() => {});
    return result;
  });
  return result;
}

// In-memory cache with TTL to avoid repeated full vault scans
let _memoryCache: { memories: Memory[]; vaultPath: string; ts: number; stamp: string } | null =
  null;
const CACHE_TTL_MS = 10_000; // 10 seconds

// The cache only knows about this process's own writes. Every mutation also
// rewrites a tiny stamp file, and a cache read compares it with the stamp it
// was filled under, so a second long-lived process (another MCP client) sees a
// change at once instead of after the TTL.
let _stampVault: string | null = null;
let _stampCounter = 0;

function stampPath(vaultPath: string): string {
  return join(vaultPath, '_provenance', 'mutation-stamp');
}

function readStamp(vaultPath: string): string {
  try {
    return readFileSync(stampPath(vaultPath), 'utf-8');
  } catch {
    return '';
  }
}

function writeStamp(vaultPath: string): void {
  try {
    mkdirSync(dirname(stampPath(vaultPath)), { recursive: true });
    writeFileSync(stampPath(vaultPath), `${Date.now()}-${process.pid}-${++_stampCounter}`, 'utf-8');
  } catch {
    // Best effort: without a stamp the TTL still bounds staleness.
  }
}

export function invalidateCache() {
  const vaultPath = _memoryCache?.vaultPath ?? _stampVault;
  _memoryCache = null;
  if (vaultPath) writeStamp(vaultPath);
}

export async function walkMarkdownFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('_')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walkMarkdownFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path);
  }
  return files;
}

export async function listMarkdownFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir))
      .filter((file) => file.endsWith('.md') && !file.startsWith('_'))
      .map((file) => join(dir, file));
  } catch {
    return [];
  }
}

export async function listCanonicalMemoryFiles(vaultPath: string): Promise<string[]> {
  const files: string[] = [];
  for (const type of TYPE_DIRS) {
    files.push(...await listMarkdownFiles(join(vaultPath, 'global', TYPE_TO_SUBDIR[type])));
  }
  try {
    for (const project of await readdir(join(vaultPath, 'projects'))) {
      for (const type of TYPE_DIRS) {
        files.push(...await listMarkdownFiles(join(vaultPath, 'projects', project, TYPE_TO_SUBDIR[type])));
      }
    }
  } catch { /* no projects */ }
  return files;
}

export interface ReadAllMemoriesOptions {
  /**
   * Skip the TTL cache and rescan the vault. `invalidateCache` only clears the
   * cache of the process that mutated a memory, so a long-lived reader (the
   * visualizer) can otherwise serve a memory another Nexus process already
   * removed. The rescan still refreshes the cache for subsequent readers.
   */
  bypassCache?: boolean;
}

export async function readAllMemories(
  vaultPath: string,
  opts: ReadAllMemoriesOptions = {},
): Promise<Memory[]> {
  _stampVault = vaultPath;
  // Read before scanning: a write that lands mid-scan changes the stamp, so the
  // next read rescans instead of trusting a half-old snapshot.
  const stamp = readStamp(vaultPath);
  if (
    !opts.bypassCache &&
    _memoryCache &&
    _memoryCache.vaultPath === vaultPath &&
    _memoryCache.stamp === stamp &&
    Date.now() - _memoryCache.ts < CACHE_TTL_MS
  ) {
    return _memoryCache.memories;
  }

  loadProjectAliases(vaultPath);
  const memories: Memory[] = [];

  async function scanDir(dir: string) {
    try {
      const files = await listMarkdownFiles(dir);
      for (const filePath of files) {
        try {
          const raw = await readFile(filePath, 'utf-8');
          const m = parseMemoryFile(filePath, raw);
          if (!m.canonical_project_id) {
            m.canonical_project_id = normalizeProjectId(m.project);
          }
          memories.push(m);
        } catch {
          // skip malformed files
        }
      }
    } catch {
      // dir doesn't exist
    }
  }

  for (const type of TYPE_DIRS) {
    await scanDir(join(vaultPath, 'global', TYPE_TO_SUBDIR[type]));
  }

  try {
    const projectsDir = join(vaultPath, 'projects');
    const projects = await readdir(projectsDir);
    for (const proj of projects) {
      for (const type of TYPE_DIRS) {
        await scanDir(join(projectsDir, proj, TYPE_TO_SUBDIR[type]));
      }
    }
  } catch {
    // no projects dir yet
  }

  _memoryCache = { memories, vaultPath, ts: Date.now(), stamp };
  return memories;
}

export async function listMemories(filter?: {
  type?: MemoryType;
  tier?: Tier;
  project?: string;
  /** Global memories plus memories belonging to this active project. */
  scopeProject?: string;
  tags?: string[];
  visibility?: MemoryVisibility;
  nowMs?: number;
}): Promise<Memory[]> {
  const vaultPath = await getVaultPath();
  let memories = await readAllMemories(vaultPath);
  memories = memories.filter((memory) => isMemoryVisible(
    memory,
    filter?.visibility ?? 'request',
    filter?.nowMs,
  ));

  if (filter?.type) memories = memories.filter((m) => m.type === filter.type);
  if (filter?.tier) memories = memories.filter((m) => m.tier === filter.tier);
  if (filter?.project)
    memories = memories.filter((m) =>
      sameProject(m.canonical_project_id || m.project, filter.project!),
    );
  if (filter?.scopeProject !== undefined) {
    memories = memories.filter(
      (memory) =>
        memory.tier === 'global' ||
        (
          memory.tier === 'project' &&
          !!filter.scopeProject &&
          sameProject(memory.canonical_project_id || memory.project, filter.scopeProject)
        ),
    );
  }
  if (filter?.tags?.length) {
    memories = memories.filter((m) =>
      filter.tags!.some((tag) => m.tags.includes(tag)),
    );
  }

  return memories.sort((a, b) => b.weight - a.weight);
}

export interface ScoreBreakdown {
  termScore: number;
  bodyScore: number;
  structuredScore: number;
  weightMul: number;
  tierMul: number;
  recencyMul: number;
  /** Confidence plus the derived corroboration step; 1 for a default, uncorroborated memory. */
  confidenceMul?: number;
}

export async function searchMemories(
  query: string,
  opts?: {
    type?: MemoryType;
    tier?: Tier;
    project?: string;
    /** Global memories plus memories belonging to this active project. */
    scopeProject?: string;
    limit?: number;
    explain?: boolean;
    visibility?: MemoryVisibility;
    nowMs?: number;
  },
): Promise<
  Array<
    Memory & {
      score: number;
      scoreBreakdown?: ScoreBreakdown;
    }
  >
> {
  const vaultPath = await getVaultPath();
  let memories = await readAllMemories(vaultPath);
  memories = memories.filter((memory) => isMemoryVisible(
    memory,
    opts?.visibility ?? 'request',
    opts?.nowMs,
  ));

  if (opts?.type) memories = memories.filter((m) => m.type === opts.type);
  if (opts?.tier) memories = memories.filter((m) => m.tier === opts.tier);
  if (opts?.project)
    memories = memories.filter((m) =>
      sameProject(m.canonical_project_id || m.project, opts.project!),
    );
  if (opts?.scopeProject !== undefined) {
    memories = memories.filter(
      (memory) =>
        memory.tier === 'global' ||
        (
          memory.tier === 'project' &&
          !!opts.scopeProject &&
          sameProject(memory.canonical_project_id || memory.project, opts.scopeProject)
        ),
    );
  }

  const terms = query.toLowerCase().split(/\s+/).filter((term) => term && !STOP_WORDS.has(term));
  const termPatterns = terms.map((term) => ({
    term,
    pattern: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'),
  }));
  const now = Date.now();
  const corroboration = await readCorroborationCounts(vaultPath);

  const scored = memories
    .filter((m) => m.confidence >= 0.5)
    .map((m) => {
      const body = m.content.toLowerCase();
      const id = m.id.toLowerCase();
      const title = m.title?.toLowerCase() ?? '';
      const tags = m.tags.map((tag) => tag.toLowerCase());
      let termScore = 0;
      let bodyScore = 0;
      let structuredScore = 0;
      let structuredHit = false;
      for (const { term, pattern } of termPatterns) {
        const count = (body.match(pattern) || []).length;
        bodyScore += Math.min(count, BODY_MATCH_CAP);
        if (id.includes(term) || title.includes(term)) {
          structuredScore += ID_TITLE_BOOST;
          structuredHit = true;
        }
        if (tags.some((tag) => tag === term)) {
          structuredScore += TAG_EXACT_BOOST;
          structuredHit = true;
        } else if (tags.some((tag) => tag.includes(term))) {
          structuredScore += TAG_SUBSTRING_BOOST;
          structuredHit = true;
        }
        if (m.type === term) {
          structuredScore += TYPE_MATCH_BOOST;
          structuredHit = true;
        }
      }
      termScore = bodyScore + structuredScore;
      const weightMul = 0.5 + m.weight;
      const tierMul =
        m.tier === 'project' &&
        opts?.scopeProject !== undefined &&
        !!opts.scopeProject &&
        sameProject(m.project, opts.scopeProject)
          ? 1.5
          : 1;
      const lastDateMs = finiteDateMs(m.last_accessed) ?? finiteDateMs(m.created);
      const daysSince = lastDateMs === null ? 365 : (now - lastDateMs) / 86400000;
      const recencyMul = 1 + 1 / (daysSince + 1);
      // Confidence is 1 by default, so the multiplier is neutral until feedback
      // lowers it or independent sources corroborate the memory (D7).
      const confidenceMul = Math.max(0.1, m.confidence + corroborationBonus(corroboration.get(m.id)));
      const score = termScore * weightMul * tierMul * recencyMul * confidenceMul;
      const result: Memory & { score: number; termScore: number; scoreBreakdown?: ScoreBreakdown } = {
        ...m,
        score: termScore >= Math.min(2, terms.length) || structuredHit ? score : 0,
        termScore,
      };
      if (opts?.explain) {
        result.scoreBreakdown = { termScore, bodyScore, structuredScore, weightMul, tierMul, recencyMul, confidenceMul };
      }
      return result;
    });

  const ranked = scored
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score);
  const relevanceFloor = (ranked[0]?.termScore ?? 0) * RELATIVE_FLOOR;
  const results = ranked
    .filter((m) => m.termScore >= relevanceFloor)
    .slice(0, opts?.limit ?? 5);

  return results;
}

export interface PruneEligibilityOptions {
  maxAgeDays?: number;
  /** @deprecated Lifetime access count no longer vetoes stale eligibility. */
  minAccessCount?: number;
  nowMs?: number;
}

/**
 * The moment a memory's prune horizon is measured from. Validated memories age
 * from their last confirmed use; legacy memories without `last_validated` keep
 * aging from their last access (or creation) until a backfill or use sets it.
 */
export function validationBasis(memory: Memory): { ms: number | null; source: 'validated' | 'accessed' } {
  const validated = finiteDateMs(memory.last_validated);
  if (validated !== null) return { ms: validated, source: 'validated' };
  return { ms: finiteDateMs(memory.last_accessed) ?? finiteDateMs(memory.created), source: 'accessed' };
}

function pruneSignals(memory: Memory, opts: PruneEligibilityOptions = {}): {
  ageDays: number;
  basis: 'validated' | 'accessed';
  horizonDays: number;
  oldEnough: boolean;
  lowWeight: boolean;
  protectedDecision: boolean;
  protectedContested: boolean;
} {
  const maxAgeDays = opts.maxAgeDays ?? 90;
  const status = memory.status ?? 'active';
  const basis = validationBasis(memory);
  const lastDateMs = basis.ms;
  const ageDays = lastDateMs === null
    ? Infinity
    : ((opts.nowMs ?? Date.now()) - lastDateMs) / 86400000;
  const lifecycleMultiplier = status === 'superseded'
    ? 0.25
    : status === 'archived'
      ? 0.5
      : 1;
  const evidenceMultiplier = memory.evidence_refs?.length > 0 ? 1.5 : 1;
  const horizon = Math.floor(maxAgeDays *
    Math.min(1, Math.max(0.1, memory.confidence)) *
    lifecycleMultiplier *
    evidenceMultiplier);
  return {
    ageDays,
    basis: basis.source,
    horizonDays: horizon,
    oldEnough: ageDays > horizon,
    lowWeight: status === 'active' ? memory.weight < 0.4 : true,
    protectedDecision: memory.type === 'decision',
    protectedContested: status === 'contested',
  };
}

export interface PruneAssessment {
  candidate: boolean;
  reason: string;
  ageDays: number;
  horizonDays: number;
}

/** Explain the exact stale-handling decision without mutating the memory. */
export function assessPruneEligibility(
  memory: Memory,
  opts: PruneEligibilityOptions = {},
): PruneAssessment {
  const signals = pruneSignals(memory, opts);
  let reason: string;
  if (signals.protectedDecision) {
    reason = 'retained: decisions are permanently protected';
  } else if (signals.protectedContested) {
    reason = 'retained: contested memories require human resolution';
  } else if (!signals.oldEnough) {
    reason = `retained: ${signals.basis === 'validated' ? 'last validation' : 'last access (not yet validated)'} is within the ${signals.horizonDays}-day evidence/lifecycle horizon`;
  } else if (!signals.lowWeight) {
    reason = 'retained: active memory weight is at or above 0.4';
  } else {
    reason = `stale candidate: ${signals.basis === 'validated' ? 'last validation' : 'last access (not yet validated)'} exceeds the ${signals.horizonDays}-day horizon and weight is below 0.4`;
  }
  return {
    candidate: !signals.protectedDecision &&
      !signals.protectedContested &&
      signals.oldEnough &&
      signals.lowWeight,
    reason,
    ageDays: signals.ageDays,
    horizonDays: signals.horizonDays,
  };
}

export function isPruneCandidate(
  memory: Memory,
  opts: PruneEligibilityOptions = {},
): boolean {
  return assessPruneEligibility(memory, opts).candidate;
}

export interface PruneMaintenanceStatus {
  candidates: number;
  candidatesWithPriorAccess: number;
  lastRun?: MaintenanceEvent;
}

export async function getPruneMaintenanceStatus(
  opts: PruneEligibilityOptions = {},
): Promise<PruneMaintenanceStatus> {
  const vaultPath = await getVaultPath();
  const [memories, runs] = await Promise.all([
    readAllMemories(vaultPath),
    readMaintenanceEvents(vaultPath),
  ]);
  const candidates = memories.filter((memory) => isPruneCandidate(memory, opts)).length;
  const candidatesWithPriorAccess = memories.filter(
    (memory) => memory.access_count > 0 && isPruneCandidate(memory, opts),
  ).length;
  return { candidates, candidatesWithPriorAccess, lastRun: runs.at(-1) };
}

export async function pruneMemories(opts?: {
  dryRun?: boolean;
  maxAgeDays?: number;
  minAccessCount?: number;
}): Promise<{ removed: string[]; conflicts: Array<[string, string]> }> {
  const vaultPath = await getVaultPath();
  const memories = await readAllMemories(vaultPath);
  const removed: string[] = [];
  const conflicts: Array<[string, string]> = [];
  const pruneStartedAt = Date.now();
  const eligibility = {
    maxAgeDays: opts?.maxAgeDays,
    minAccessCount: opts?.minAccessCount,
    nowMs: pruneStartedAt,
  };

  // Detect same id in both tiers
  const byId = new Map<string, Memory[]>();
  for (const m of memories) {
    const group = byId.get(m.id) || [];
    group.push(m);
    byId.set(m.id, group);
  }
  for (const group of byId.values()) {
    if (group.length > 1) {
      const g = group.find((m) => m.tier === 'global');
      const p = group.find((m) => m.tier === 'project');
      if (g && p) conflicts.push([g.id, p.id]);
    }
  }

  // Age out unused, old, low-weight memories. Re-check under the lock because
  // a context injection may have touched the memory since the initial scan.
  for (const m of memories) {
    if (!isPruneCandidate(m, eligibility)) continue;
    if (opts?.dryRun) {
      removed.push(m.id);
      continue;
    }

    let pruned = false;
    try {
      pruned = await withMemoryLock(vaultPath, m.id, async () => {
        const current = await findMemoryByIdUncached(vaultPath, m.id);
        if (!current || !isPruneCandidate(current, eligibility)) return false;
        await unlink(current.filePath);
        invalidateCache();
        await removeEmbedding(vaultPath, m.id).catch(() => {});
        await logEvent(vaultPath, {
          ts: now(),
          memory_id: m.id,
          event: 'pruned',
        }).catch(() => {});
        return true;
      });
    } catch {
      // Another maintenance process can retry later.
    }
    if (pruned) {
      removed.push(m.id);
    }
  }

  if (!opts?.dryRun && removed.length > 0) invalidateCache();
  if (!opts?.dryRun) {
    await logMaintenanceEvent(vaultPath, {
      ts: now(),
      task: 'prune',
      candidates: memories.filter((memory) => isPruneCandidate(memory, eligibility)).length,
      removed: removed.length,
      conflicts: conflicts.length,
    }).catch(() => {});
  }
  return { removed, conflicts };
}

export type FeedbackOutcome = 'helpful' | 'wrong' | 'stale';

export interface FeedbackOptions {
  source?: 'manual' | 'extract';
  sessionId?: string;
  evidenceRefs?: string[];
  feedbackId?: string;
}

export async function applyFeedback(
  id: string,
  outcome: FeedbackOutcome,
  opts: FeedbackOptions = {},
): Promise<Memory | null> {
  const vaultPath = await getVaultPath();
  const updated = await withMemoryLock(vaultPath, id, async () => {
    let lifecycleChanged = false;
    const memory = await findMemoryByIdUncached(vaultPath, id);
    if (!memory) return null;
    const raw = await readFile(memory.filePath, 'utf-8');
    const parsed = matter(raw);

    if (outcome === 'helpful') {
      parsed.data.weight = Math.min(
        1.0,
        finiteNumber(parsed.data.weight, 0.5) + 0.05,
      );
      parsed.data.last_validated = now();
    } else if (outcome === 'wrong') {
      parsed.data.confidence = Math.max(
        0,
        finiteNumber(parsed.data.confidence, 1) - 0.2,
      );
      parsed.data.weight = Math.max(
        0.1,
        finiteNumber(parsed.data.weight, 0.5) - 0.1,
      );
      if (memory.status === 'active') {
        parsed.data.schema_version = MEMORY_SCHEMA_VERSION;
        parsed.data.status = 'contested';
        parsed.data.contested_reason = 'feedback: reported wrong';
        lifecycleChanged = true;
      }
    } else if (outcome === 'stale') {
      parsed.data.confidence = Math.max(
        0,
        finiteNumber(parsed.data.confidence, 1) - 0.3,
      );
      if (memory.status === 'active' || memory.status === 'contested') {
        parsed.data.schema_version = MEMORY_SCHEMA_VERSION;
        parsed.data.status = 'archived';
        lifecycleChanged = true;
      }
    }

    await writeMemoryFile(memory.filePath, parsed.content, parsed.data);
    invalidateCache();
    const result = parseMemoryFile(
      memory.filePath,
      matter.stringify(parsed.content, parsed.data),
      id,
    );
    await logEvent(vaultPath, {
      ts: now(),
      memory_id: id,
      event: 'feedback',
      outcome,
      ...(opts.source ? { source: opts.source } : {}),
      ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
      ...(opts.evidenceRefs?.length ? { evidence_refs: opts.evidenceRefs } : {}),
      ...(opts.feedbackId ? { feedback_id: opts.feedbackId } : {}),
      fields: [
        ...(outcome === 'helpful' || outcome === 'wrong' ? ['weight'] : []),
        ...(outcome === 'helpful' ? ['last_validated'] : []),
        ...(outcome === 'wrong' || outcome === 'stale' ? ['confidence'] : []),
        ...(lifecycleChanged ? ['status'] : []),
      ],
    }).catch(() => {});
    if (lifecycleChanged) await upsertMemoryEmbeddings(vaultPath, result).catch(() => {});
    return result;
  });
  return updated;
}

const DECAY_RATE = 0.995; // per day; weight-0.5 hits prune floor (~0.4) in ~45 days of no access
const MIN_DECAY_INTERVAL_HOURS = 20; // skip if decayed less than this many hours ago

export async function decayAllMemories(opts?: {
  dryRun?: boolean;
}): Promise<{ decayed: number; skipped: number }> {
  const vaultPath = await getVaultPath();
  const memories = await readAllMemories(vaultPath);
  const nowMs = Date.now();
  let decayed = 0;
  let skipped = 0;

  for (const m of memories) {
    if (m.type === 'decision') {
      skipped++;
      continue;
    }

    if (opts?.dryRun) {
      const lastDecayed = finiteDateMs(m.last_decayed) ?? finiteDateMs(m.created);
      if (
        lastDecayed === null ||
        (nowMs - lastDecayed) / 3600000 < MIN_DECAY_INTERVAL_HOURS
      ) {
        skipped++;
      } else {
        decayed++;
      }
      continue;
    }

    try {
      const outcome = await withMemoryLock(vaultPath, m.id, async () => {
        const current = await findMemoryByIdUncached(vaultPath, m.id);
        if (!current) return 'skipped' as const;
        const raw = await readFile(current.filePath, 'utf-8');
        const parsed = matter(raw);
        const lastDecayed =
          finiteDateMs(parsed.data.last_decayed) ??
          finiteDateMs(parsed.data.created);

        if (lastDecayed === null) {
          parsed.data.last_decayed = new Date(nowMs).toISOString();
          await writeMemoryFile(current.filePath, parsed.content, parsed.data);
          invalidateCache();
          return 'skipped' as const;
        }

        const hoursSinceDecay = (nowMs - lastDecayed) / 3600000;
        if (hoursSinceDecay < MIN_DECAY_INTERVAL_HOURS) {
          return 'skipped' as const;
        }

        const daysSinceDecay = hoursSinceDecay / 24;
        const currentWeight = finiteNumber(parsed.data.weight, 0.5);
        const newWeight = Math.max(
          0.1,
          currentWeight * Math.pow(DECAY_RATE, daysSinceDecay),
        );
        parsed.data.weight = Math.round(newWeight * 10000) / 10000;
        parsed.data.last_decayed = new Date(nowMs).toISOString();
        await writeMemoryFile(current.filePath, parsed.content, parsed.data);
        invalidateCache();
        return 'decayed' as const;
      });
      if (outcome === 'decayed') decayed++;
      else skipped++;
    } catch {
      skipped++;
    }
  }

  if (!opts?.dryRun && decayed > 0) invalidateCache();
  return { decayed, skipped };
}
