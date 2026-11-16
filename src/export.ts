import { readFile, writeFile, mkdir, readdir, copyFile } from 'fs/promises';
import { join, relative, resolve } from 'path';
import { existsSync } from 'fs';
import { getVaultPath, ensureVaultStructure, listMemories } from './vault.js';
import { listEpisodes } from './episodes.js';
import { controlTokenFindings, secretFindings } from './content-guards.js';
import { errorMessage } from './error-message.js';

interface ExportManifest {
  version: string;
  exported: string;
  memoryCount: number;
  episodeCount: number;
  files: string[];
}

export async function exportVault(outDir: string): Promise<ExportManifest> {
  const vaultPath = await getVaultPath();
  await mkdir(outDir, { recursive: true });

  const memories = await listMemories({ visibility: 'audit' });
  const episodes = await listEpisodes();
  const files: string[] = [];

  for (const m of memories) {
    const rel = relative(vaultPath, m.filePath);
    const dest = join(outDir, rel);
    await mkdir(join(outDir, rel.split('/').slice(0, -1).join('/')), { recursive: true }).catch(() => {});
    await copyFile(m.filePath, dest);
    files.push(rel);
  }

  for (const e of episodes) {
    const rel = relative(vaultPath, e.filePath);
    const dest = join(outDir, rel);
    await mkdir(join(outDir, rel.split('/').slice(0, -1).join('/')), { recursive: true }).catch(() => {});
    await copyFile(e.filePath, dest);
    files.push(rel);
  }

  const manifest: ExportManifest = {
    version: '1.0',
    exported: new Date().toISOString(),
    memoryCount: memories.length,
    episodeCount: episodes.length,
    files,
  };

  await writeFile(join(outDir, '_manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  return manifest;
}

export async function importVault(
  srcDir: string,
  opts?: { merge?: boolean; dryRun?: boolean }
): Promise<{ imported: number; skipped: number; errors: string[] }> {
  const vaultPath = await getVaultPath();
  const manifestPath = join(srcDir, '_manifest.json');

  if (!existsSync(srcDir)) {
    throw new Error(`Import directory not found: ${srcDir}`);
  }

  let files: string[] = [];
  if (existsSync(manifestPath)) {
    const raw = await readFile(manifestPath, 'utf-8');
    const manifest: ExportManifest = JSON.parse(raw);
    files = manifest.files;
  } else {
    // no manifest — scan for .md files
    files = await scanMdFiles(srcDir, srcDir);
  }

  await ensureVaultStructure(vaultPath);

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const rel of files) {
    const src = join(srcDir, rel);
    const dest = join(vaultPath, rel);

    // Path traversal guard
    const resolvedDest = resolve(dest);
    const resolvedVault = resolve(vaultPath);
    if (!resolvedDest.startsWith(resolvedVault + '/') && resolvedDest !== resolvedVault) {
      errors.push(`Path traversal blocked: ${rel}`);
      continue;
    }

    if (!existsSync(src)) {
      errors.push(`Missing: ${rel}`);
      continue;
    }

    if (existsSync(dest) && !opts?.merge) {
      skipped++;
      continue;
    }

    // Imports copy files verbatim, bypassing saveMemory, so apply the same
    // write-time guards here (dry runs report rejections too).
    const text = await readFile(src, 'utf-8');
    const rejected = [...secretFindings(text), ...controlTokenFindings(text)];
    if (rejected.length) {
      errors.push(`Rejected ${rel}: contains ${rejected.join(', ')}`);
      continue;
    }

    if (opts?.dryRun) {
      imported++;
      continue;
    }

    try {
      await mkdir(join(dest, '..'), { recursive: true }).catch(() => {});
      await copyFile(src, dest);
      imported++;
    } catch (err) {
      errors.push(`Error importing ${rel}: ${errorMessage(err)}`);
    }
  }

  return { imported, skipped, errors };
}

async function scanMdFiles(root: string, dir: string): Promise<string[]> {
  const results: string[] = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory() && !e.name.startsWith('_')) {
        results.push(...await scanMdFiles(root, full));
      } else if (e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('_')) {
        results.push(relative(root, full));
      }
    }
  } catch {
    // unreadable directory: return what was collected
  }
  return results;
}
