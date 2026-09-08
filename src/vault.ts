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
import { join, dirname } from 'path';
import { homedir } from 'os';
import { existsSync } from 'fs';
import matter from 'gray-matter';
import {
  upsertEmbedding,
  removeEmbedding,
  memoryEmbedText,
  searchSimilar,
  lookupById,
} from './embeddings.js';
import {
  logEvent,
  logMaintenanceEvent,
  readMaintenanceEvents,
  type MaintenanceEvent,
} from './provenance.js';
import { sameProject } from './project.js';

export type MemoryType =
  | 'preference'
  | 'pattern'
  | 'context'
  | 'style'
  | 'decision';
export type Tier = 'global' | 'project';

export interface Memory {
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

const CONFIG_PATH = join(homedir(), '.nexus', 'config.json');
const DEFAULT_VAULT_PATH = join(homedir(), 'obsidian', 'nexus');

export async function loadConfig(): Promise<VaultConfig> {
  try {
    const raw = await readFile(CONFIG_PATH, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return { vaultPath: DEFAULT_VAULT_PATH };
  }
}

export async function saveConfig(config: VaultConfig): Promise<void> {
  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
}

export async function getVaultPath(): Promise<string> {
  if (process.env.NEXUS_VAULT_PATH) return process.env.NEXUS_VAULT_PATH;
  const config = await loadConfig();
  return config.vaultPath.replace(/^~/, homedir());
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

export async function initVault(): Promise<{
  vaultPath: string;
  created: boolean;
}> {
  const config = await loadConfig();
  const vaultPath = config.vaultPath.replace(/^~/, homedir());
  const isNew = !existsSync(vaultPath);
  await ensureVaultStructure(vaultPath);
  if (!existsSync(CONFIG_PATH)) {
    await saveConfig({ vaultPath: config.vaultPath });
  }
  return { vaultPath, created: isNew };
}

function now(): string {
  return new Date().toISOString();
}

const MEMORY_LOCK_TIMEOUT_MS = 5_000;
const MEMORY_LOCK_STALE_MS = 30_000;

function memoryLockPath(vaultPath: string, id: string): string {
  const key = createHash('sha256').update(id).digest('hex');
  return join(vaultPath, '_locks', `${key}.lock`);
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Serialize memory mutations across overlapping hook processes. */
async function withMemoryLock<T>(
  vaultPath: string,
  id: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lockPath = memoryLockPath(vaultPath, id);
  await mkdir(dirname(lockPath), { recursive: true });
  const started = Date.now();

  while (true) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(`${process.pid}\n${now()}\n`, 'utf-8');
        return await operation();
      } finally {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

      // Recover from a process that exited while holding the lock.
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > MEMORY_LOCK_STALE_MS) {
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
  // 'suppress' lets reflect.ts emit its own targeted events instead of 'created'.
  provenance?: 'created' | 'suppress';
}): Promise<Memory> {
  const weight = finiteNumber(params.weight, 0.5);
  const confidence = finiteNumber(params.confidence, 1);
  const vaultPath = await getVaultPath();
  const tier = params.tier ?? 'global';
  const project = params.project ?? '';
  await mkdir(tierDir(vaultPath, tier, project, params.type), {
    recursive: true,
  });

  const id = params.id ?? generateId();
  const filename = params.title
    ? `${slugify(params.title)}-${id.slice(0, 8)}`
    : id;
  const ts = now();

  const frontmatter: Record<string, unknown> = {
    id,
    type: params.type,
    tier,
    project,
    tags: params.tags || [],
    created: ts,
    last_accessed: ts,
    last_decayed: ts,
    access_count: 0,
    confidence,
    weight,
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
  const create = async () => {
    // Imports and migrations can supply IDs. Refuse to create a second file
    // for an existing logical memory; callers must use updateMemory instead.
    if (params.id && await findMemoryByIdUncached(vaultPath, id)) {
      throw new Error(`Memory already exists: ${id}`);
    }
    await writeMemoryFile(filePath, '\n' + params.content.trim(), frontmatter);
  };
  if (params.id) await withMemoryLock(vaultPath, id, create);
  else await create();
  invalidateCache();

  const memory: Memory = {
    id,
    type: params.type,
    tier,
    project,
    tags: params.tags || [],
    created: ts,
    last_accessed: ts,
    last_decayed: ts,
    access_count: 0,
    confidence,
    weight,
    content: params.content.trim(),
    filePath,
    ...(params.title ? { title: params.title } : {}),
    ...(params.source ? { source: params.source } : {}),
    ...(params.session_id ? { session_id: params.session_id } : {}),
    ...(params.derived_from?.length ? { derived_from: params.derived_from } : {}),
  };
  upsertEmbedding(vaultPath, id, memoryEmbedText(memory), {
    type: memory.type,
    tier: memory.tier,
    project: memory.project,
    filePath: memory.filePath,
  }).catch(() => {});
  if ((params.provenance ?? 'created') === 'created') {
    logEvent(vaultPath, {
      ts,
      memory_id: id,
      event: 'created',
      ...(params.source ? { source: params.source } : {}),
      ...(params.session_id ? { session_id: params.session_id } : {}),
    }).catch(() => {});
  }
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

export async function touchMemory(m: Memory): Promise<void> {
  try {
    const vaultPath = await getVaultPath();
    let reinforcement: { from: number; to: number } | undefined;
    await withMemoryLock(vaultPath, m.id, async () => {
      // Re-read under the lock. If another operation already deleted this
      // memory, returning here prevents a late touch from recreating it.
      const raw = await readFile(m.filePath, 'utf-8');
      const current = parseMemoryFile(m.filePath, raw);
      if (current.id !== m.id) return;
      const parsed = matter(raw);
      const prevAccessed = parsed.data.last_accessed as string | undefined;
      const prevCount = finiteNumber(parsed.data.access_count, 0);

      parsed.data.last_accessed = now();
      parsed.data.access_count = prevCount + 1;

      // Decisions are permanent — exempt from reinforcement (and decay).
      if (current.type !== 'decision') {
        const prevAccessedMs = finiteDateMs(prevAccessed);
        const hoursSinceLast = prevAccessedMs !== null
          ? (Date.now() - prevAccessedMs) / 3600000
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
    });
    if (reinforcement) {
      logEvent(vaultPath, {
        ts: now(),
        memory_id: m.id,
        event: 'reinforced',
        from: reinforcement.from,
        to: reinforcement.to,
      }).catch(() => {});
    }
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
  return {
    id: d.id || fallbackId || filePath.replace(/.*\//, '').replace('.md', ''),
    type: (d.type || 'preference') as MemoryType,
    tier: (d.tier || 'global') as Tier,
    project: d.project || '',
    tags: d.tags || [],
    created: d.created || '',
    last_accessed: d.last_accessed || d.created || '',
    last_decayed: d.last_decayed || d.created || '',
    access_count: finiteNumber(d.access_count, 0),
    confidence: finiteNumber(d.confidence, 1.0),
    weight: finiteNumber(d.weight, 0.5),
    content: parsed.content.trim(),
    filePath,
    ...(d.title ? { title: d.title as string } : {}),
    ...(d.source ? { source: d.source as 'manual' | 'extract' } : {}),
    ...(d.session_id ? { session_id: d.session_id as string } : {}),
    ...(Array.isArray(d.derived_from) ? { derived_from: d.derived_from as string[] } : {}),
  };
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
    try {
      const raw = await readFile(filePath, 'utf-8');
      const memory = parseMemoryFile(filePath, raw, id);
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

export async function deleteMemory(id: string): Promise<boolean> {
  const vaultPath = await getVaultPath();
  const deleted = await withMemoryLock(vaultPath, id, async () => {
    const memory = await findMemoryByIdUncached(vaultPath, id);
    if (!memory) return false;
    await unlink(memory.filePath);
    invalidateCache();
    return true;
  });
  if (!deleted) return false;
  removeEmbedding(vaultPath, id).catch(() => {});
  logEvent(vaultPath, {
    ts: now(),
    memory_id: id,
    event: 'deleted',
  }).catch(() => {});
  return true;
}

export async function updateMemory(
  id: string,
  patch: {
    content?: string;
    tags?: string[];
    weight?: number;
    confidence?: number;
    derived_from?: string[];
  },
): Promise<Memory | null> {
  const vaultPath = await getVaultPath();
  const updated = await withMemoryLock(vaultPath, id, async () => {
    const memory = await findMemoryByIdUncached(vaultPath, id);
    if (!memory) return null;
    const raw = await readFile(memory.filePath, 'utf-8');
    const parsed = matter(raw);

    if (patch.tags !== undefined) parsed.data.tags = patch.tags;
    if (patch.weight !== undefined) parsed.data.weight = patch.weight;
    if (patch.confidence !== undefined) parsed.data.confidence = patch.confidence;
    if (patch.derived_from !== undefined) {
      parsed.data.derived_from = patch.derived_from;
    }

    const newContent =
      patch.content !== undefined ? patch.content : parsed.content.trim();
    await writeMemoryFile(
      memory.filePath,
      '\n' + newContent.trim(),
      parsed.data,
    );
    invalidateCache();
    return parseMemoryFile(
      memory.filePath,
      matter.stringify('\n' + newContent.trim(), parsed.data),
      id,
    );
  });
  if (!updated) return null;

  // Re-embed when content OR tags change: memoryEmbedText folds tags into the
  // embedding input, so a tag-only edit would otherwise leave the vector stale.
  if (
    patch.content !== undefined ||
    patch.tags !== undefined ||
    patch.derived_from !== undefined
  ) {
    upsertEmbedding(vaultPath, id, memoryEmbedText(updated), {
      type: updated.type,
      tier: updated.tier,
      project: updated.project,
      filePath: updated.filePath,
    }).catch(() => {});
  }
  const changedFields = (
    ['content', 'tags', 'weight', 'confidence', 'derived_from'] as const
  )
    .filter((f) => patch[f] !== undefined);
  if (changedFields.length) {
    logEvent(vaultPath, {
      ts: now(),
      memory_id: id,
      event: 'edited',
      fields: changedFields,
    }).catch(() => {});
  }
  return updated;
}

// In-memory cache with TTL to avoid repeated full vault scans
let _memoryCache: { memories: Memory[]; vaultPath: string; ts: number } | null =
  null;
const CACHE_TTL_MS = 10_000; // 10 seconds

export function invalidateCache() {
  _memoryCache = null;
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

export async function readAllMemories(vaultPath: string): Promise<Memory[]> {
  if (
    _memoryCache &&
    _memoryCache.vaultPath === vaultPath &&
    Date.now() - _memoryCache.ts < CACHE_TTL_MS
  ) {
    return _memoryCache.memories;
  }

  const memories: Memory[] = [];

  async function scanDir(
    dir: string,
    defaultTier: Tier,
    defaultProject: string,
  ) {
    try {
      const files = await listMarkdownFiles(dir);
      for (const filePath of files) {
        try {
          const raw = await readFile(filePath, 'utf-8');
          const m = parseMemoryFile(filePath, raw);
          if (!m.tier || m.tier === 'global') m.tier = defaultTier;
          if (!m.project) m.project = defaultProject;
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
    await scanDir(
      join(vaultPath, 'global', TYPE_TO_SUBDIR[type]),
      'global',
      '',
    );
  }

  try {
    const projectsDir = join(vaultPath, 'projects');
    const projects = await readdir(projectsDir);
    for (const proj of projects) {
      for (const type of TYPE_DIRS) {
        await scanDir(
          join(projectsDir, proj, TYPE_TO_SUBDIR[type]),
          'project',
          proj,
        );
      }
    }
  } catch {
    // no projects dir yet
  }

  _memoryCache = { memories, vaultPath, ts: Date.now() };
  return memories;
}

export async function listMemories(filter?: {
  type?: MemoryType;
  tier?: Tier;
  project?: string;
  /** Global memories plus memories belonging to this active project. */
  scopeProject?: string;
  tags?: string[];
}): Promise<Memory[]> {
  const vaultPath = await getVaultPath();
  let memories = await readAllMemories(vaultPath);

  if (filter?.type) memories = memories.filter((m) => m.type === filter.type);
  if (filter?.tier) memories = memories.filter((m) => m.tier === filter.tier);
  if (filter?.project)
    memories = memories.filter((m) => sameProject(m.project, filter.project!));
  if (filter?.scopeProject !== undefined) {
    memories = memories.filter(
      (memory) =>
        memory.tier === 'global' ||
        (
          memory.tier === 'project' &&
          !!filter.scopeProject &&
          sameProject(memory.project, filter.scopeProject)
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
  },
): Promise<
  Array<
    Memory & {
      score: number;
      scoreBreakdown?: {
        termScore: number;
        bodyScore: number;
        structuredScore: number;
        weightMul: number;
        tierMul: number;
        recencyMul: number;
      };
    }
  >
> {
  const vaultPath = await getVaultPath();
  let memories = await readAllMemories(vaultPath);

  if (opts?.type) memories = memories.filter((m) => m.type === opts.type);
  if (opts?.tier) memories = memories.filter((m) => m.tier === opts.tier);
  if (opts?.project)
    memories = memories.filter((m) => sameProject(m.project, opts.project!));
  if (opts?.scopeProject !== undefined) {
    memories = memories.filter(
      (memory) =>
        memory.tier === 'global' ||
        (
          memory.tier === 'project' &&
          !!opts.scopeProject &&
          sameProject(memory.project, opts.scopeProject)
        ),
    );
  }

  const terms = query.toLowerCase().split(/\s+/).filter((term) => term && !STOP_WORDS.has(term));
  const termPatterns = terms.map((term) => ({
    term,
    pattern: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'),
  }));
  const now = Date.now();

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
      const score = termScore * weightMul * tierMul * recencyMul;
      const result: Memory & { score: number; termScore: number; scoreBreakdown?: any } = {
        ...m,
        score: termScore >= Math.min(2, terms.length) || structuredHit ? score : 0,
        termScore,
      };
      if (opts?.explain) {
        result.scoreBreakdown = { termScore, bodyScore, structuredScore, weightMul, tierMul, recencyMul };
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
  minAccessCount?: number;
  nowMs?: number;
}

function pruneSignals(memory: Memory, opts: PruneEligibilityOptions = {}): {
  oldEnough: boolean;
  lowWeight: boolean;
  accessEligible: boolean;
  protectedDecision: boolean;
} {
  const maxAgeDays = opts.maxAgeDays ?? 90;
  const minAccessCount = opts.minAccessCount ?? 0;
  const lastDateMs = finiteDateMs(memory.last_accessed) ?? finiteDateMs(memory.created);
  const ageDays = lastDateMs === null
    ? Infinity
    : ((opts.nowMs ?? Date.now()) - lastDateMs) / 86400000;
  const horizon = Math.floor(
    maxAgeDays * Math.min(1, Math.max(0.1, memory.confidence)),
  );
  return {
    oldEnough: ageDays > horizon,
    lowWeight: memory.weight < 0.4,
    accessEligible: memory.access_count <= minAccessCount,
    protectedDecision: memory.type === 'decision',
  };
}

export function isPruneCandidate(
  memory: Memory,
  opts: PruneEligibilityOptions = {},
): boolean {
  const signals = pruneSignals(memory, opts);
  return !signals.protectedDecision && signals.oldEnough && signals.lowWeight && signals.accessEligible;
}

export interface PruneMaintenanceStatus {
  candidates: number;
  oldLowWeightProtectedByAccess: number;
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
  const oldLowWeightProtectedByAccess = memories.filter((memory) => {
    const signals = pruneSignals(memory, opts);
    return !signals.protectedDecision && signals.oldEnough && signals.lowWeight && !signals.accessEligible;
  }).length;
  return { candidates, oldLowWeightProtectedByAccess, lastRun: runs.at(-1) };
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
        return true;
      });
    } catch {
      // Another maintenance process can retry later.
    }
    if (pruned) {
      removed.push(m.id);
      removeEmbedding(vaultPath, m.id).catch(() => {});
      logEvent(vaultPath, {
        ts: now(),
        memory_id: m.id,
        event: 'pruned',
      }).catch(() => {});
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

export async function applyFeedback(
  id: string,
  outcome: FeedbackOutcome,
): Promise<Memory | null> {
  const vaultPath = await getVaultPath();
  const updated = await withMemoryLock(vaultPath, id, async () => {
    const memory = await findMemoryByIdUncached(vaultPath, id);
    if (!memory) return null;
    const raw = await readFile(memory.filePath, 'utf-8');
    const parsed = matter(raw);

    if (outcome === 'helpful') {
      parsed.data.weight = Math.min(
        1.0,
        finiteNumber(parsed.data.weight, 0.5) + 0.05,
      );
    } else if (outcome === 'wrong') {
      parsed.data.confidence = Math.max(
        0,
        finiteNumber(parsed.data.confidence, 1) - 0.2,
      );
      parsed.data.weight = Math.max(
        0.1,
        finiteNumber(parsed.data.weight, 0.5) - 0.1,
      );
    } else if (outcome === 'stale') {
      parsed.data.confidence = Math.max(
        0,
        finiteNumber(parsed.data.confidence, 1) - 0.3,
      );
    }

    await writeMemoryFile(memory.filePath, parsed.content, parsed.data);
    invalidateCache();
    return parseMemoryFile(
      memory.filePath,
      matter.stringify(parsed.content, parsed.data),
      id,
    );
  });
  if (!updated) return null;
  logEvent(vaultPath, {
    ts: now(),
    memory_id: id,
    event: 'feedback',
    outcome,
  }).catch(() => {});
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
