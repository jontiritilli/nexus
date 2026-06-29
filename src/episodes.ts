import { readFile, writeFile, mkdir, readdir, unlink } from 'fs/promises';
import { join } from 'path';
import matter from 'gray-matter';
import { getVaultPath } from './vault.js';

export interface Episode {
  id: string;
  title: string;
  project: string;
  tags: string[];
  created: string;
  summary: string;
  memoryIds: string[];
  filePath: string;
}

function episodeDir(vaultPath: string, yearMonth: string): string {
  return join(vaultPath, 'episodes', yearMonth);
}

function currentYearMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function generateEpisodeId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40)
    .replace(/-$/, '');
  const ts = Date.now().toString(36).slice(-4);
  return `ep-${currentYearMonth()}-${slug}-${ts}`;
}

export async function saveEpisode(params: {
  title: string;
  summary: string;
  project?: string;
  tags?: string[];
  memoryIds?: string[];
  id?: string;
}): Promise<Episode> {
  const vaultPath = await getVaultPath();
  const ym = currentYearMonth();
  const dir = episodeDir(vaultPath, ym);
  await mkdir(dir, { recursive: true });

  const id = params.id || generateEpisodeId(params.title);
  const now = new Date().toISOString();

  const frontmatter = {
    id,
    title: params.title,
    project: params.project ?? '',
    tags: params.tags ?? [],
    created: now,
    memory_ids: params.memoryIds ?? [],
  };

  const fileContent = matter.stringify('\n' + params.summary.trim(), frontmatter);
  const filePath = join(dir, `${id}.md`);
  await writeFile(filePath, fileContent, 'utf-8');

  return {
    id,
    title: params.title,
    project: params.project ?? '',
    tags: params.tags ?? [],
    created: now,
    summary: params.summary.trim(),
    memoryIds: params.memoryIds ?? [],
    filePath,
  };
}

export async function listEpisodes(filter?: {
  project?: string;
  tags?: string[];
  limit?: number;
  yearMonth?: string;
}): Promise<Episode[]> {
  const vaultPath = await getVaultPath();
  const episodesRoot = join(vaultPath, 'episodes');
  const episodes: Episode[] = [];

  let months: string[] = [];
  try {
    months = await readdir(episodesRoot);
  } catch {
    return [];
  }

  if (filter?.yearMonth) {
    months = months.filter((m) => m === filter.yearMonth);
  }

  for (const ym of months.sort().reverse()) {
    const dir = join(episodesRoot, ym);
    let files: string[] = [];
    try { files = await readdir(dir); } catch { continue; }

    for (const file of files) {
      if (!file.endsWith('.md')) continue;
      try {
        const filePath = join(dir, file);
        const raw = await readFile(filePath, 'utf-8');
        const parsed = matter(raw);
        const d = parsed.data;
        episodes.push({
          id: d.id || file.replace('.md', ''),
          title: d.title || '',
          project: d.project || '',
          tags: Array.isArray(d.tags) ? d.tags : (d.tags ? String(d.tags).split(',').map((t: string) => t.trim()).filter(Boolean) : []),
          created: d.created || '',
          summary: parsed.content.trim(),
          memoryIds: d.memory_ids || [],
          filePath,
        });
      } catch {
        // skip malformed
      }
    }
  }

  let result = episodes;
  if (filter?.project) result = result.filter((e) => e.project === filter.project);
  if (filter?.tags?.length) {
    result = result.filter((e) => filter.tags!.some((t) => e.tags.includes(t)));
  }
  if (filter?.limit) result = result.slice(0, filter.limit);
  return result;
}

export async function getEpisode(id: string): Promise<Episode | null> {
  const all = await listEpisodes();
  return all.find((e) => e.id === id) ?? null;
}

export async function recentEpisodes(limit = 3): Promise<Episode[]> {
  return listEpisodes({ limit });
}

export async function deleteEpisode(id: string): Promise<boolean> {
  const episode = await getEpisode(id);
  if (!episode) return false;
  await unlink(episode.filePath);
  return true;
}
