import { join } from 'path';
import { homedir } from 'os';
import type { Memory } from './vault.js';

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

export function memoryEmbedText(m: Pick<Memory, 'tags' | 'content'>): string {
  const tags = Array.isArray(m.tags) ? m.tags : [];
  const tagStr = tags.join(' ');
  return tagStr ? `${tagStr}\n${m.content}` : m.content;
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
  vector: number[];
  type: string;
  tier: string;
  project: string;
  filePath: string;
}

async function openTable(vaultPath: string) {
  const lancedb = await import('@lancedb/lancedb');
  const db = await lancedb.connect(join(vaultPath, DB_DIR));
  const names = await db.tableNames();
  if (!names.includes(TABLE)) return null;
  return db.openTable(TABLE);
}

async function getOrCreateTable(vaultPath: string, firstRecord: VectorRecord) {
  const lancedb = await import('@lancedb/lancedb');
  const db = await lancedb.connect(join(vaultPath, DB_DIR));
  const names = await db.tableNames();
  if (names.includes(TABLE)) return db.openTable(TABLE);
  return db.createTable(TABLE, [firstRecord]);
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
  meta?: { type?: string; tier?: string; project?: string; filePath?: string }
): Promise<void> {
  const vector = await embed(text);
  const record: VectorRecord = {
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
  opts?: { limit?: number; type?: string; tier?: string; project?: string }
): Promise<Array<{ id: string; score: number; filePath: string }>> {
  const tbl = await openTable(vaultPath);
  if (!tbl) return [];

  let q = tbl.search(queryVec).limit(opts?.limit ?? 5);

  const filters: string[] = [];
  if (opts?.type) filters.push(`type = '${sqlEscape(opts.type)}'`);
  if (opts?.tier) filters.push(`tier = '${sqlEscape(opts.tier)}'`);
  if (opts?.project) filters.push(`project = '${sqlEscape(opts.project)}'`);
  if (filters.length) q = q.where(filters.join(' AND '));

  const rows = await q.toArray();
  // _distance is squared L2; for unit vectors: cosine_sim = 1 - (L2² / 2)
  return rows.map((r: any) => ({
    id: r.id as string,
    score: 1 - (r._distance / 2),
    filePath: (r.filePath || '') as string,
  }));
}

export async function rebuildIndex(
  vaultPath: string,
  memories: Array<Pick<Memory, 'id' | 'tags' | 'content' | 'type' | 'tier' | 'project' | 'filePath'>>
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

  // Embed all in parallel — model inference is the bottleneck
  const CONCURRENCY = 8;
  const records: VectorRecord[] = new Array(memories.length);
  for (let i = 0; i < memories.length; i += CONCURRENCY) {
    const batch = memories.slice(i, i + CONCURRENCY);
    const embedded = await Promise.all(
      batch.map((m) => embed(memoryEmbedText(m)).then((vector) => ({
        id: m.id, vector, type: m.type, tier: m.tier, project: m.project, filePath: m.filePath,
      })))
    );
    for (let j = 0; j < embedded.length; j++) records[i + j] = embedded[j];
  }

  if (names.includes(TABLE)) {
    const tbl = await db.openTable(TABLE);
    await tbl.delete('id IS NOT NULL');
    await tbl.add(records);
  } else {
    await db.createTable(TABLE, records);
  }
}
