import { readFile, writeFile, mkdir, readdir, unlink } from 'fs/promises';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { existsSync } from 'fs';
import matter from 'gray-matter';
import {
  upsertEmbedding,
  removeEmbedding,
  memoryEmbedText,
  searchSimilar,
} from './embeddings.js';
import { generateCanvas } from './canvas.js';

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
  access_count: number;
  confidence: number;
  weight: number;
  content: string;
  filePath: string;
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
  return { preference: 'pref', pattern: 'pat', context: 'ctx', style: 'style', decision: 'dec' }[type];
}

export function generateId(content: string, type: MemoryType): string {
  const words = content.trim().split(/\s+/).slice(0, 6).join(' ');
  return `${typePrefix(type)}-${slugify(words)}`;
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
  await updateCanvas(vaultPath);
  return { vaultPath, created: isNew };
}

function memoryFilePath(
  vaultPath: string,
  type: MemoryType,
  id: string,
  tier: Tier = 'global',
  project = '',
): string {
  return join(tierDir(vaultPath, tier, project, type), `${id}.md`);
}

function today(): string {
  return new Date().toISOString().split('T')[0];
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
}): Promise<Memory> {
  const vaultPath = await getVaultPath();
  const tier = params.tier ?? 'global';
  const project = params.project ?? '';
  await mkdir(tierDir(vaultPath, tier, project, params.type), {
    recursive: true,
  });

  const id =
    params.id || generateId(params.title || params.content, params.type);
  const now = today();

  const frontmatter = {
    id,
    type: params.type,
    tier,
    project,
    tags: params.tags || [],
    created: now,
    last_accessed: now,
    access_count: 0,
    confidence: params.confidence ?? 1.0,
    weight: params.weight ?? 0.5,
  };

  const fileContent = matter.stringify(
    '\n' + params.content.trim(),
    frontmatter,
  );
  const filePath = memoryFilePath(vaultPath, params.type, id, tier, project);
  await writeFile(filePath, fileContent, 'utf-8');
  updateCanvas(vaultPath).catch(() => {});

  const memory: Memory = {
    ...frontmatter,
    content: params.content.trim(),
    filePath,
  };
  upsertEmbedding(vaultPath, id, memoryEmbedText(memory), {
    type: memory.type,
    tier: memory.tier,
    project: memory.project,
  }).catch(() => {});
  updateWikilinks(vaultPath, memory).catch(() => {});
  return memory;
}

async function touchMemory(m: Memory): Promise<void> {
  try {
    const raw = await readFile(m.filePath, 'utf-8');
    const parsed = matter(raw);
    parsed.data.last_accessed = today();
    parsed.data.access_count = (parsed.data.access_count ?? 0) + 1;
    await writeFile(
      m.filePath,
      matter.stringify(parsed.content, parsed.data),
      'utf-8',
    );
  } catch {
    // non-fatal
  }
}

export async function getMemory(id: string): Promise<Memory | null> {
  const vaultPath = await getVaultPath();
  const all = await readAllMemories(vaultPath);
  const m = all.find((m) => m.id === id) ?? null;
  if (m) touchMemory(m).catch(() => {});
  return m;
}

export async function deleteMemory(id: string): Promise<boolean> {
  const vaultPath = await getVaultPath();
  const m = await getMemory(id);
  if (!m) return false;
  await unlink(m.filePath);
  updateCanvas(vaultPath).catch(() => {});
  removeEmbedding(vaultPath, id).catch(() => {});
  return true;
}

async function readAllMemories(vaultPath: string): Promise<Memory[]> {
  const memories: Memory[] = [];

  async function scanDir(
    dir: string,
    defaultTier: Tier,
    defaultProject: string,
  ) {
    try {
      const files = await readdir(dir);
      for (const file of files) {
        if (!file.endsWith('.md') || file.startsWith('_')) continue;
        try {
          const filePath = join(dir, file);
          const raw = await readFile(filePath, 'utf-8');
          const parsed = matter(raw);
          const d = parsed.data;
          memories.push({
            id: d.id || file.replace('.md', ''),
            type: (d.type || 'preference') as MemoryType,
            tier: (d.tier || defaultTier) as Tier,
            project: d.project || defaultProject,
            tags: d.tags || [],
            created: d.created || '',
            last_accessed: d.last_accessed || d.created || '',
            access_count: d.access_count ?? 0,
            confidence: d.confidence ?? 1.0,
            weight: d.weight ?? 0.5,
            content: parsed.content.trim(),
            filePath,
          });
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

  return memories;
}

export async function listMemories(filter?: {
  type?: MemoryType;
  tier?: Tier;
  project?: string;
  tags?: string[];
}): Promise<Memory[]> {
  const vaultPath = await getVaultPath();
  let memories = await readAllMemories(vaultPath);

  if (filter?.type) memories = memories.filter((m) => m.type === filter.type);
  if (filter?.tier) memories = memories.filter((m) => m.tier === filter.tier);
  if (filter?.project)
    memories = memories.filter((m) => m.project === filter.project);
  if (filter?.tags?.length) {
    memories = memories.filter((m) =>
      filter.tags!.some((tag) => m.tags.includes(tag)),
    );
  }

  return memories.sort((a, b) => b.weight - a.weight);
}

export async function searchMemories(
  query: string,
  opts?: { type?: MemoryType; tier?: Tier; project?: string; limit?: number; explain?: boolean },
): Promise<Array<Memory & { score: number; scoreBreakdown?: { termScore: number; weightMul: number; tierMul: number; recencyMul: number } }>> {
  const vaultPath = await getVaultPath();
  let memories = await readAllMemories(vaultPath);

  if (opts?.type) memories = memories.filter((m) => m.type === opts.type);
  if (opts?.tier) memories = memories.filter((m) => m.tier === opts.tier);
  if (opts?.project)
    memories = memories.filter((m) => m.project === opts.project);

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const tierBoost: Record<Tier, number> = { project: 1.5, global: 1.0 };
  const now = Date.now();

  const scored = memories
    .filter((m) => m.confidence >= 0.5)
    .map((m) => {
      const haystack = [m.id, m.content, m.tags.join(' '), m.type]
        .join(' ')
        .toLowerCase();
      let termScore = 0;
      for (const term of terms) {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const count = (haystack.match(new RegExp(escaped, 'g')) || []).length;
        termScore += count;
        if (m.id.includes(term)) termScore += 2;
        if (m.tags.some((t) => t.toLowerCase().includes(term))) termScore += 3;
      }
      const weightMul = 0.5 + m.weight;
      const tierMul = tierBoost[m.tier] ?? 1;
      const lastDate = m.last_accessed || m.created;
      const daysSince = lastDate
        ? (now - new Date(lastDate).getTime()) / 86400000
        : 365;
      const recencyMul = 1 + 1 / (daysSince + 1);
      const score = termScore * weightMul * tierMul * recencyMul;
      const result: Memory & { score: number; scoreBreakdown?: any } = { ...m, score };
      if (opts?.explain) {
        result.scoreBreakdown = { termScore, weightMul, tierMul, recencyMul };
      }
      return result;
    });

  const results = scored
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, opts?.limit ?? 5);

  for (const m of results) touchMemory(m).catch(() => {});
  return results;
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
  const maxAgeDays = opts?.maxAgeDays ?? 90;
  const minAccessCount = opts?.minAccessCount ?? 0;
  const now = Date.now();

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

  // Age out: unused, old, low weight (decisions never age out)
  for (const m of memories) {
    if (m.type === 'decision') continue;
    const lastDate = m.last_accessed || m.created;
    const ageDays = lastDate
      ? (now - new Date(lastDate).getTime()) / 86400000
      : Infinity;
    if (
      ageDays > maxAgeDays &&
      m.access_count <= minAccessCount &&
      m.weight < 0.4
    ) {
      removed.push(m.id);
      if (!opts?.dryRun) {
        await unlink(m.filePath).catch(() => {});
        removeEmbedding(vaultPath, m.id).catch(() => {});
      }
    }
  }

  if (!opts?.dryRun && removed.length > 0)
    updateCanvas(vaultPath).catch(() => {});
  return { removed, conflicts };
}

async function setWikilinkSection(filePath: string, relatedIds: string[]): Promise<void> {
  try {
    const raw = await readFile(filePath, 'utf-8');
    const parsed = matter(raw);
    // strip existing ## Related section
    const body = parsed.content.replace(/\n## Related\n[\s\S]*$/, '').trimEnd();
    const related = relatedIds.length
      ? '\n\n## Related\n' + relatedIds.map((id) => `- [[${id}]]`).join('\n')
      : '';
    await writeFile(filePath, matter.stringify(body + related, parsed.data), 'utf-8');
  } catch {
    // non-fatal
  }
}

async function updateWikilinks(vaultPath: string, saved: Memory): Promise<void> {
  if (!saved.tags.length) return;
  const all = await readAllMemories(vaultPath);
  // memories that share at least one tag with `saved`, excluding itself
  const related = all.filter(
    (m) => m.id !== saved.id && m.tags.some((t) => saved.tags.includes(t)),
  );
  const relatedIds = related.map((m) => m.id);
  // update the newly saved file
  await setWikilinkSection(saved.filePath, relatedIds);
  // update each related file to include the new memory
  for (const m of related) {
    const mRelated = all
      .filter((o) => o.id !== m.id && o.tags.some((t) => m.tags.includes(t)))
      .map((o) => o.id);
    await setWikilinkSection(m.filePath, mRelated);
  }
}

function updateCanvas(_vaultPath: string): Promise<void> {
  return generateCanvas()
    .then(() => {})
    .catch(() => {});
}
