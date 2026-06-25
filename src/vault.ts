import { readFile, writeFile, mkdir, readdir, unlink } from 'fs/promises';
import { join, dirname, relative } from 'path';
import { homedir } from 'os';
import { existsSync } from 'fs';
import matter from 'gray-matter';
import { upsertEmbedding, removeEmbedding, memoryEmbedText } from './embeddings.js';

export type MemoryType = 'preference' | 'pattern' | 'context' | 'style';

export interface Memory {
  id: string;
  type: MemoryType;
  tags: string[];
  created: string;
  weight: number;
  content: string;
  filePath: string;
}

export interface VaultConfig {
  vaultPath: string;
}

const TYPE_TO_DIR: Record<MemoryType, string> = {
  preference: 'preferences',
  pattern: 'patterns',
  context: 'context',
  style: 'style',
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

function typePrefix(type: MemoryType): string {
  return { preference: 'pref', pattern: 'pat', context: 'ctx', style: 'style' }[type];
}

export function generateId(content: string, type: MemoryType): string {
  const words = content.trim().split(/\s+/).slice(0, 6).join(' ');
  return `${typePrefix(type)}-${slugify(words)}`;
}

export async function ensureVaultStructure(vaultPath: string): Promise<void> {
  for (const dir of Object.values(TYPE_TO_DIR)) {
    await mkdir(join(vaultPath, dir), { recursive: true });
  }
}

export async function initVault(): Promise<{ vaultPath: string; created: boolean }> {
  const config = await loadConfig();
  const vaultPath = config.vaultPath.replace(/^~/, homedir());
  const isNew = !existsSync(vaultPath);
  await ensureVaultStructure(vaultPath);
  if (!existsSync(CONFIG_PATH)) {
    await saveConfig({ vaultPath: config.vaultPath });
  }
  await updateIndex(vaultPath);
  return { vaultPath, created: isNew };
}

function memoryFilePath(vaultPath: string, type: MemoryType, id: string): string {
  return join(vaultPath, TYPE_TO_DIR[type], `${id}.md`);
}

export async function saveMemory(params: {
  content: string;
  type: MemoryType;
  tags?: string[];
  id?: string;
  weight?: number;
  title?: string;
}): Promise<Memory> {
  const vaultPath = await getVaultPath();
  await ensureVaultStructure(vaultPath);

  const id = params.id || generateId(params.title || params.content, params.type);
  const today = new Date().toISOString().split('T')[0];

  const frontmatter = {
    id,
    type: params.type,
    tags: params.tags || [],
    created: today,
    weight: params.weight ?? 0.5,
  };

  const fileContent = matter.stringify('\n' + params.content.trim(), frontmatter);
  const filePath = memoryFilePath(vaultPath, params.type, id);
  await writeFile(filePath, fileContent, 'utf-8');
  await updateIndex(vaultPath);

  const memory: Memory = { ...frontmatter, content: params.content.trim(), filePath };
  upsertEmbedding(vaultPath, id, memoryEmbedText(memory)).catch(() => {});
  return memory;
}

export async function getMemory(id: string): Promise<Memory | null> {
  const vaultPath = await getVaultPath();
  for (const type of Object.keys(TYPE_TO_DIR) as MemoryType[]) {
    const filePath = memoryFilePath(vaultPath, type, id);
    try {
      const raw = await readFile(filePath, 'utf-8');
      const parsed = matter(raw);
      return {
        id: parsed.data.id || id,
        type: (parsed.data.type || type) as MemoryType,
        tags: parsed.data.tags || [],
        created: parsed.data.created || '',
        weight: parsed.data.weight ?? 0.5,
        content: parsed.content.trim(),
        filePath,
      };
    } catch {
      // not in this dir
    }
  }
  return null;
}

export async function deleteMemory(id: string): Promise<boolean> {
  const vaultPath = await getVaultPath();
  for (const type of Object.keys(TYPE_TO_DIR) as MemoryType[]) {
    const filePath = memoryFilePath(vaultPath, type, id);
    try {
      await unlink(filePath);
      await updateIndex(vaultPath);
      removeEmbedding(vaultPath, id).catch(() => {});
      return true;
    } catch {
      // not in this dir
    }
  }
  return false;
}

async function readAllMemories(vaultPath: string): Promise<Memory[]> {
  const memories: Memory[] = [];
  for (const [type, dir] of Object.entries(TYPE_TO_DIR)) {
    const dirPath = join(vaultPath, dir);
    try {
      const files = await readdir(dirPath);
      for (const file of files) {
        if (!file.endsWith('.md')) continue;
        try {
          const filePath = join(dirPath, file);
          const raw = await readFile(filePath, 'utf-8');
          const parsed = matter(raw);
          memories.push({
            id: parsed.data.id || file.replace('.md', ''),
            type: (parsed.data.type || type) as MemoryType,
            tags: parsed.data.tags || [],
            created: parsed.data.created || '',
            weight: parsed.data.weight ?? 0.5,
            content: parsed.content.trim(),
            filePath,
          });
        } catch {
          // skip malformed files
        }
      }
    } catch {
      // dir doesn't exist yet
    }
  }
  return memories;
}

export async function listMemories(filter?: {
  type?: MemoryType;
  tags?: string[];
}): Promise<Memory[]> {
  const vaultPath = await getVaultPath();
  let memories = await readAllMemories(vaultPath);

  if (filter?.type) memories = memories.filter(m => m.type === filter.type);
  if (filter?.tags?.length) {
    memories = memories.filter(m => filter.tags!.some(tag => m.tags.includes(tag)));
  }

  return memories.sort((a, b) => b.weight - a.weight);
}

export async function searchMemories(
  query: string,
  opts?: { type?: MemoryType; limit?: number }
): Promise<Array<Memory & { score: number }>> {
  const vaultPath = await getVaultPath();
  let memories = await readAllMemories(vaultPath);

  if (opts?.type) memories = memories.filter(m => m.type === opts.type);

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);

  const scored = memories.map(m => {
    const haystack = [m.id, m.content, m.tags.join(' '), m.type].join(' ').toLowerCase();
    let score = 0;
    for (const term of terms) {
      const count = (haystack.match(new RegExp(term, 'g')) || []).length;
      score += count;
      if (m.id.includes(term)) score += 2;
      if (m.tags.some(t => t.toLowerCase().includes(term))) score += 3;
    }
    score *= 0.5 + m.weight;
    return { ...m, score };
  });

  return scored
    .filter(m => m.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, opts?.limit ?? 5);
}

async function updateIndex(vaultPath: string): Promise<void> {
  try {
    const memories = await readAllMemories(vaultPath);
    const lines = [
      '# Nexus Memory Index',
      '',
      `_${memories.length} memories — last updated ${new Date().toISOString().split('T')[0]}_`,
      '',
    ];

    for (const [type, dir] of Object.entries(TYPE_TO_DIR)) {
      const group = memories.filter(m => m.type === type);
      if (group.length === 0) continue;
      lines.push(`## ${dir.charAt(0).toUpperCase() + dir.slice(1)}`);
      for (const m of group) {
        const rel = relative(vaultPath, m.filePath).replace('.md', '');
        lines.push(`- [[${rel}]] — ${m.content.split('\n')[0].slice(0, 80)}`);
      }
      lines.push('');
    }

    await writeFile(join(vaultPath, '_index.md'), lines.join('\n'), 'utf-8');
  } catch {
    // non-fatal
  }
}
