import { readFile, writeFile, mkdir, readdir, unlink } from 'fs/promises';
import { join } from 'path';
import matter from 'gray-matter';
import { getVaultPath } from './vault.js';

const TYPE_TO_SUBDIR: Record<string, string> = {
  preference: 'preferences',
  pattern: 'patterns',
  context: 'context',
  style: 'style',
};

export async function migrate(): Promise<{ migrated: number; skipped: number }> {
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
        await writeFile(newPath, matter.stringify(parsed.content, parsed.data), 'utf-8');
        await unlink(oldPath);
        migrated++;
      } catch {
        skipped++;
      }
    }
  }

  return { migrated, skipped };
}
