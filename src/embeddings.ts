import { join } from 'path';
import { homedir } from 'os';
import type { Memory } from './vault.js';
import { deriveMemorySummary, normalizeInjectionPolicy, type MemoryVisibility } from './memory-schema.js';
import { normalizeProjectId } from './project.js';

let _pipeline: any = null;

async function getPipeline(): Promise<any> {
  if (_pipeline) return _pipeline;
  const { pipeline, env } = await import('@xenova/transformers');
  env.cacheDir = join(homedir(), '.nexus', 'models');
  _pipeline = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
    progress_callback: () => {},
  });
  return _pipeline;
}

export type EmbeddableMemory = Pick<Memory, 'tags' | 'content'> & Partial<Pick<
  Memory,
  'summary' | 'type' | 'tier' | 'project' | 'canonical_project_id'
>>;

export const MEMORY_CHUNK_BODY_CHARACTERS = 800;
export const MEMORY_CHUNK_OVERLAP_CHARACTERS = 120;

export function memoryEmbedText(m: Pick<Memory, 'tags' | 'content'>): string {
  const tags = Array.isArray(m.tags) ? m.tags : [];
  const tagStr = tags.join(' ');
  return tagStr ? `${tagStr}\n${m.content}` : m.content;
}

/** Deterministically split content at nearby whitespace with bounded overlap. */
export function chunkMemoryContent(
  content: string,
  maxCharacters = MEMORY_CHUNK_BODY_CHARACTERS,
  overlapCharacters = MEMORY_CHUNK_OVERLAP_CHARACTERS,
): string[] {
  const normalized = content.trim();
  if (!normalized || normalized.length <= maxCharacters) return [normalized];
  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    const targetEnd = Math.min(normalized.length, start + maxCharacters);
    let end = targetEnd;
    if (targetEnd < normalized.length) {
      const minimumBoundary = start + Math.floor(maxCharacters * 0.6);
      const newline = normalized.lastIndexOf('\n', targetEnd);
      const space = normalized.lastIndexOf(' ', targetEnd);
      const boundary = Math.max(newline, space);
      if (boundary >= minimumBoundary) end = boundary;
    }
    const chunk = normalized.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= normalized.length) break;
    let nextStart = Math.max(start + 1, end - overlapCharacters);
    if (nextStart > 0 && !/\s/.test(normalized[nextStart - 1])) {
      const boundary = normalized.indexOf(' ', nextStart);
      if (boundary >= 0 && boundary < end) nextStart = boundary + 1;
    }
    start = nextStart;
    while (start < end && /\s/.test(normalized[start])) start++;
  }
  return chunks.length ? chunks : [''];
}

function memoryIdentityText(memory: EmbeddableMemory): string {
  const summary = memory.summary?.trim() || deriveMemorySummary(memory.content);
  const tags = Array.isArray(memory.tags) ? memory.tags.filter(Boolean).join(', ') : '';
  const scope = memory.tier === 'project'
    ? `project/${memory.canonical_project_id || memory.project || 'unknown'}`
    : memory.tier || 'global';
  return [
    summary ? `Summary: ${summary}` : '',
    memory.type ? `Type: ${memory.type}` : '',
    `Scope: ${scope}`,
    tags ? `Tags: ${tags}` : '',
  ].filter(Boolean).join('\n');
}

/** One bounded embedding input per body chunk, all mapped to the canonical ID. */
export function memoryEmbeddingChunks(memory: EmbeddableMemory): string[] {
  const identity = memoryIdentityText(memory);
  return chunkMemoryContent(memory.content).map((body) =>
    `${identity}${identity && body ? '\n' : ''}${body ? `Content:\n${body}` : ''}`.trim(),
  );
}

export async function embed(text: string): Promise<number[]> {
  const extractor = await getPipeline();
  const output = await extractor(text, { pooling: 'mean', normalize: true });
  return Array.from(output.data as Float32Array);
}

// LanceDB helpers

const DB_DIR = '_lancedb';
const TABLE = 'memories';

interface VectorRecord extends Record<string, unknown> {
  id: string;
  chunkId: string;
  chunkIndex: number;
  chunkCount: number;
  vector: number[];
  type: string;
  tier: string;
  project: string;
  canonicalProject: string;
  status: string;
  injectionPolicy: string;
  sensitivity: string;
  validFromMs: number;
  expiresAtMs: number;
  filePath: string;
}

type LegacyVectorRecord = Pick<VectorRecord, 'id' | 'vector' | 'type' | 'tier' | 'project' | 'filePath'>;

type IndexedMemory = Pick<Memory,
  'id' | 'tags' | 'content' | 'summary' | 'type' | 'tier' | 'project' |
  'canonical_project_id' | 'status' | 'injection_policy' | 'sensitivity' |
  'valid_from' | 'expires_at' | 'filePath'
>;

function timestampOrSentinel(value: string | undefined): number {
  if (!value) return -1;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : -1;
}

function indexedMetadata(memory: IndexedMemory) {
  return {
    id: memory.id,
    type: memory.type,
    tier: memory.tier,
    project: memory.project,
    canonicalProject: memory.canonical_project_id,
    status: memory.status,
    injectionPolicy: normalizeInjectionPolicy(memory.injection_policy),
    sensitivity: memory.sensitivity,
    validFromMs: timestampOrSentinel(memory.valid_from),
    expiresAtMs: timestampOrSentinel(memory.expires_at),
    filePath: memory.filePath,
  };
}

async function openTable(vaultPath: string) {
  const lancedb = await import('@lancedb/lancedb');
  const db = await lancedb.connect(join(vaultPath, DB_DIR));
  const names = await db.tableNames();
  if (!names.includes(TABLE)) return null;
  return db.openTable(TABLE);
}

async function getOrCreateTable(vaultPath: string, firstRecord: VectorRecord | LegacyVectorRecord) {
  const lancedb = await import('@lancedb/lancedb');
  const db = await lancedb.connect(join(vaultPath, DB_DIR));
  const names = await db.tableNames();
  if (names.includes(TABLE)) return db.openTable(TABLE);
  return db.createTable(TABLE, [firstRecord]);
}

async function tableSupportsChunks(table: Awaited<ReturnType<typeof openTable>>): Promise<boolean> {
  if (!table) return false;
  const schema = await table.schema();
  return schema.fields.some((field) => field.name === 'chunkId');
}

// Escape a string value for use in a LanceDB SQL-like filter.
// Single quotes are doubled (standard SQL escaping); backslashes are escaped.
function sqlEscape(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "''");
}

export async function upsertEmbedding(
  vaultPath: string,
  id: string,
  text: string,
  meta?: { type?: string; tier?: string; project?: string; filePath?: string },
  embedder: (text: string) => Promise<number[]> = embed,
): Promise<void> {
  const vector = await embedder(text);
  const record: LegacyVectorRecord = {
    id,
    vector,
    type: meta?.type ?? '',
    tier: meta?.tier ?? 'global',
    project: meta?.project ?? '',
    filePath: meta?.filePath ?? '',
  };
  const tbl = await getOrCreateTable(vaultPath, record);
  // delete existing row then add fresh (LanceDB has no native upsert by id)
  try { await tbl.delete(`id = '${sqlEscape(id)}'`); } catch { /* row didn't exist */ }
  await tbl.add([record]);
}

export async function upsertMemoryEmbeddings(
  vaultPath: string,
  memory: IndexedMemory,
  embedder: (text: string) => Promise<number[]> = embed,
): Promise<void> {
  const chunks = memoryEmbeddingChunks(memory);
  const vectors = await Promise.all(chunks.map((chunk) => embedder(chunk)));
  const base = indexedMetadata(memory);
  const firstLegacy: LegacyVectorRecord = {
    id: base.id,
    vector: vectors[0],
    type: base.type,
    tier: base.tier,
    project: base.project,
    filePath: base.filePath,
  };
  const tbl = await getOrCreateTable(vaultPath, {
    ...base,
    chunkId: `${memory.id}:0`,
    chunkIndex: 0,
    chunkCount: chunks.length,
    vector: vectors[0],
  });
  const supportsChunks = await tableSupportsChunks(tbl);
  const records: Array<VectorRecord | LegacyVectorRecord> = supportsChunks
    ? vectors.map((vector, chunkIndex) => ({
        ...base,
        chunkId: `${memory.id}:${chunkIndex}`,
        chunkIndex,
        chunkCount: chunks.length,
        vector,
      }))
    : vectors.map((vector) => ({ ...firstLegacy, vector }));
  try { await tbl.delete(`id = '${sqlEscape(memory.id)}'`); } catch { /* row didn't exist */ }
  await tbl.add(records);
}

export async function removeEmbedding(vaultPath: string, id: string): Promise<void> {
  const tbl = await openTable(vaultPath);
  if (!tbl) return;
  await tbl.delete(`id = '${sqlEscape(id)}'`);
}

export async function lookupById(vaultPath: string, id: string): Promise<string | null> {
  const tbl = await openTable(vaultPath);
  if (!tbl) return null;
  const rows = await tbl.query().where(`id = '${sqlEscape(id)}'`).limit(1).toArray();
  if (rows.length === 0) return null;
  return rows[0].filePath || null;
}

export async function searchSimilar(
  vaultPath: string,
  queryVec: number[],
  opts?: {
    limit?: number;
    type?: string;
    tier?: string;
    project?: string;
    scopeProject?: string;
    visibility?: MemoryVisibility;
    nowMs?: number;
  },
): Promise<Array<{ id: string; score: number; filePath: string; chunkIndex?: number }>> {
  const tbl = await openTable(vaultPath);
  if (!tbl) return [];
  const schema = await tbl.schema();
  const fields = new Set(schema.fields.map((field) => field.name));
  const supportsPolicyFilters = [
    'canonicalProject', 'status', 'injectionPolicy', 'validFromMs', 'expiresAtMs',
  ].every((field) => fields.has(field));

  const filters: string[] = [];
  if (opts?.type) filters.push(`type = '${sqlEscape(opts.type)}'`);
  if (opts?.tier) filters.push(`tier = '${sqlEscape(opts.tier)}'`);
  if (opts?.project) {
    const project = normalizeProjectId(opts.project);
    filters.push(supportsPolicyFilters
      ? `canonicalProject = '${sqlEscape(project)}'`
      : `project = '${sqlEscape(opts.project)}'`);
  }
  if (supportsPolicyFilters && opts?.scopeProject !== undefined) {
    const project = normalizeProjectId(opts.scopeProject);
    filters.push(project
      ? `(tier = 'global' OR (tier = 'project' AND canonicalProject = '${sqlEscape(project)}'))`
      : `tier = 'global'`);
  }
  if (supportsPolicyFilters && opts?.visibility && opts.visibility !== 'audit') {
    filters.push(`status = 'active'`);
    if (opts.visibility === 'automatic') filters.push(`injectionPolicy = 'automatic'`);
    // Request visibility admits automatic and on_request. A stale row holding
    // the retired `never` value counts as on_request, so no policy filter applies.
    const nowMs = opts.nowMs ?? Date.now();
    filters.push(`(validFromMs < 0 OR validFromMs <= ${nowMs})`);
    filters.push(`(expiresAtMs < 0 OR expiresAtMs > ${nowMs})`);
  }
  const distinctLimit = opts?.limit ?? 5;
  const maximumRowLimit = 10_000;
  let rowLimit = Math.min(maximumRowLimit, Math.max(distinctLimit * 8, distinctLimit + 50));
  const bestByMemory = new Map<string, { id: string; score: number; filePath: string; chunkIndex?: number }>();
  while (true) {
    let query = tbl.search(queryVec).limit(rowLimit);
    if (filters.length) query = query.where(filters.join(' AND '));
    const rows = await query.toArray();
    // _distance is squared L2; for unit vectors: cosine_sim = 1 - (L2² / 2)
    for (const row of rows as any[]) {
      const hit = {
        id: row.id as string,
        score: 1 - (row._distance / 2),
        filePath: (row.filePath || '') as string,
        ...(typeof row.chunkIndex === 'number' ? { chunkIndex: row.chunkIndex } : {}),
      };
      const previous = bestByMemory.get(hit.id);
      if (!previous || hit.score > previous.score) bestByMemory.set(hit.id, hit);
    }
    if (bestByMemory.size >= distinctLimit || rows.length < rowLimit || rowLimit >= maximumRowLimit) break;
    rowLimit = Math.min(maximumRowLimit, rowLimit * 2);
  }
  return [...bestByMemory.values()]
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .slice(0, distinctLimit);
}

export async function rebuildIndex(
  vaultPath: string,
  memories: IndexedMemory[],
  embedder: (text: string) => Promise<number[]> = embed,
): Promise<void> {
  const lancedb = await import('@lancedb/lancedb');
  const db = await lancedb.connect(join(vaultPath, DB_DIR));
  const names = await db.tableNames();

  if (memories.length === 0) {
    // clear existing table if it exists, nothing to rebuild
    if (names.includes(TABLE)) {
      const tbl = await db.openTable(TABLE);
      await tbl.delete('id IS NOT NULL');
    }
    return;
  }

  const inputs = memories.flatMap((memory) => {
    const chunks = memoryEmbeddingChunks(memory);
    return chunks.map((text, chunkIndex) => ({ memory, text, chunkIndex, chunkCount: chunks.length }));
  });

  // Embed all chunks in parallel — model inference is the bottleneck.
  const CONCURRENCY = 8;
  const records: VectorRecord[] = new Array(inputs.length);
  for (let i = 0; i < inputs.length; i += CONCURRENCY) {
    const batch = inputs.slice(i, i + CONCURRENCY);
    const embedded = await Promise.all(
      batch.map(({ memory, text, chunkIndex, chunkCount }) => embedder(text).then((vector) => ({
        ...indexedMetadata(memory),
        chunkId: `${memory.id}:${chunkIndex}`,
        chunkIndex,
        chunkCount,
        vector,
      })))
    );
    for (let j = 0; j < embedded.length; j++) records[i + j] = embedded[j];
  }

  if (names.includes(TABLE)) {
    await db.dropTable(TABLE);
  }
  await db.createTable(TABLE, records);
}
