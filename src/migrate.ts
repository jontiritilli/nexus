import { readFile, writeFile, mkdir, readdir, stat, unlink } from 'fs/promises';
import { join } from 'path';
import matter from 'gray-matter';
import { finiteNumber, generateId, getVaultPath, invalidateCache, listCanonicalMemoryFiles, listMarkdownFiles, readAllMemories } from './vault.js';
import { rebuildIndex } from './embeddings.js';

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

export async function repairMemories(vaultPath: string, dryRun = false, files?: string[]): Promise<RepairSummary> {
  const summary: RepairSummary = { weight: 0, confidence: 0, id: 0, created: 0, last_decayed: 0, last_accessed: 0 };
  const targets = files ?? await listCanonicalMemoryFiles(vaultPath);

  for (const file of targets) {
    const raw = await readFile(file, 'utf-8');
    const parsed = matter(raw);
    parsed.data = { ...parsed.data };
    let changed = false;
    const repair = (field: keyof RepairSummary, value: unknown) => {
      parsed.data[field] = value;
      summary[field]++;
      changed = true;
    };
    if (finiteNumber(parsed.data.weight, Number.NaN) !== parsed.data.weight) repair('weight', 0.5);
    if (finiteNumber(parsed.data.confidence, Number.NaN) !== parsed.data.confidence) repair('confidence', 1);
    if (!parsed.data.id) repair('id', generateId());
    const createdMs = new Date(parsed.data.created ?? '').getTime();
    if (!Number.isFinite(createdMs)) repair('created', (await stat(file)).mtime.toISOString());
    if (!parsed.data.last_decayed) repair('last_decayed', parsed.data.created);
    if (!parsed.data.last_accessed) repair('last_accessed', parsed.data.created);
    if (changed && !dryRun) await writeFile(file, matter.stringify(parsed.content, parsed.data), 'utf-8');
  }
  return summary;
}

export async function migrate(opts?: { dryRun?: boolean; rebuild?: typeof rebuildIndex }): Promise<{ migrated: number; skipped: number; repaired: RepairSummary; reindexed: number }> {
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
        parsed.data = { ...parsed.data };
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
  if (!opts?.dryRun && migrated > 0) invalidateCache();

  const repairFiles = await listCanonicalMemoryFiles(vaultPath);
  if (opts?.dryRun) {
    for (const subdir of Object.values(TYPE_TO_SUBDIR)) {
      repairFiles.push(...await listMarkdownFiles(join(vaultPath, subdir)));
    }
  }
  const repaired = await repairMemories(vaultPath, opts?.dryRun, repairFiles);
  if (!opts?.dryRun) invalidateCache();
  let reindexed = 0;
  if (!opts?.dryRun && repaired.id > 0) {
    const memories = await readAllMemories(vaultPath);
    await (opts?.rebuild ?? rebuildIndex)(vaultPath, memories);
    reindexed = memories.length;
  }
  return { migrated, skipped, repaired, reindexed };
}
