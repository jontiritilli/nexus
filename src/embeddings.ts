import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { homedir } from 'os';
import type { Memory } from './vault.js';

type EmbeddingIndex = Record<string, number[]>;

let _pipeline: any = null;

async function getPipeline(): Promise<any> {
  if (_pipeline) return _pipeline;
  const { pipeline, env } = await import('@xenova/transformers');
  env.cacheDir = join(homedir(), '.nexus', 'models');
  // NODE_EXTRA_CA_CERTS or NODE_TLS_REJECT_UNAUTHORIZED may be needed on
  // corporate networks with intercepting proxies.
  _pipeline = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
    progress_callback: () => {},
  });
  return _pipeline;
}

export function memoryEmbedText(m: Pick<Memory, 'tags' | 'content'>): string {
  const tagStr = m.tags.join(' ');
  return tagStr ? `${tagStr}\n${m.content}` : m.content;
}

export async function embed(text: string): Promise<number[]> {
  const extractor = await getPipeline();
  const output = await extractor(text, { pooling: 'mean', normalize: true });
  return Array.from(output.data as Float32Array);
}

export function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot; // embeddings are L2-normalized, so dot product == cosine similarity
}

function embIndexPath(vaultPath: string): string {
  return join(vaultPath, '_embeddings.json');
}

export async function loadEmbeddingIndex(vaultPath: string): Promise<EmbeddingIndex> {
  try {
    const raw = await readFile(embIndexPath(vaultPath), 'utf-8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function saveEmbeddingIndex(
  vaultPath: string,
  index: EmbeddingIndex
): Promise<void> {
  await writeFile(embIndexPath(vaultPath), JSON.stringify(index), 'utf-8');
}

export async function upsertEmbedding(
  vaultPath: string,
  id: string,
  text: string
): Promise<void> {
  const index = await loadEmbeddingIndex(vaultPath);
  index[id] = await embed(text);
  await saveEmbeddingIndex(vaultPath, index);
}

export async function removeEmbedding(vaultPath: string, id: string): Promise<void> {
  const index = await loadEmbeddingIndex(vaultPath);
  if (!(id in index)) return;
  delete index[id];
  await saveEmbeddingIndex(vaultPath, index);
}
