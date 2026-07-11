import { readFile, writeFile, mkdir, readdir, stat, unlink } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'node:crypto';
import matter from 'gray-matter';
import { getVaultPath } from './vault.js';

const TYPE_TO_SUBDIR: Record<string, string> = {
  preference: 'preferences',
  pattern: 'patterns',
  context: 'context',
  style: 'style',
};

export interface RepairSummary {
  weight: number;
  confidence: number;
  id: number;
  created: number;
  last_decayed: number;
  last_accessed: number;
}

async function markdownFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await markdownFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('_')) files.push(path);
  }
  return files;
}

export async function repairMemories(vaultPath: string, dryRun = false): Promise<RepairSummary> {
  const summary: RepairSummary = { weight: 0, confidence: 0, id: 0, created: 0, last_decayed: 0, last_accessed: 0 };
  const files = [
    ...await markdownFiles(join(vaultPath, 'global')),
    ...await markdownFiles(join(vaultPath, 'projects')),
  ];

  for (const file of files) {
    const raw = await readFile(file, 'utf-8');
    const parsed = matter(raw);
    let changed = false;
    const repair = (field: keyof RepairSummary, value: unknown) => {
      parsed.data[field] = value;
      summary[field]++;
      changed = true;
    };
    if (typeof parsed.data.weight !== 'number' || !Number.isFinite(parsed.data.weight)) repair('weight', 0.5);
    if (typeof parsed.data.confidence !== 'number' || !Number.isFinite(parsed.data.confidence)) repair('confidence', 1);
    if (!parsed.data.id) repair('id', randomUUID());
    const createdMs = new Date(parsed.data.created ?? '').getTime();
    if (!Number.isFinite(createdMs)) repair('created', (await stat(file)).mtime.toISOString());
    if (!parsed.data.last_decayed) repair('last_decayed', parsed.data.created);
    if (!parsed.data.last_accessed) repair('last_accessed', parsed.data.created);
    if (changed && !dryRun) await writeFile(file, matter.stringify(parsed.content, parsed.data), 'utf-8');
  }
  return summary;
}

export async function migrate(opts?: { dryRun?: boolean }): Promise<{ migrated: number; skipped: number; repaired: RepairSummary }> {
  const vaultPath = await getVaultPath();
  let migrated = 0;
  let skipped = 0;

  for (const [, subdir] of Object.entries(TYPE_TO_SUBDIR)) {
    const oldDir = join(vaultPath, subdir);
    const newDir = join(vaultPath, 'global', subdir);
    await mkdir(newDir, { recursive: true });

    let files: string[];
    try {
      files = await readdir(oldDir);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith('.md') || file.startsWith('_')) continue;
      const oldPath = join(oldDir, file);
      const newPath = join(newDir, file);

      try {
        const raw = await readFile(oldPath, 'utf-8');
        const parsed = matter(raw);
        parsed.data.tier = 'global';
        parsed.data.project = '';
        if (!parsed.data.last_accessed) parsed.data.last_accessed = parsed.data.created || '';
        if (parsed.data.access_count === undefined) parsed.data.access_count = 0;
        if (parsed.data.confidence === undefined) parsed.data.confidence = 1.0;
        if (!opts?.dryRun) {
          await writeFile(newPath, matter.stringify(parsed.content, parsed.data), 'utf-8');
          await unlink(oldPath);
        }
        migrated++;
      } catch {
        skipped++;
      }
    }
  }

  const repaired = await repairMemories(vaultPath, opts?.dryRun);
  return { migrated, skipped, repaired };
}
