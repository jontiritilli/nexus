import { readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import matter from 'gray-matter';
import { rebuildIndex } from '../src/embeddings.js';
import { getVaultPath, listMemories } from '../src/vault.js';

const apply = process.argv.includes('--apply');
const vaultPath = await getVaultPath();

const clusters = [
  ['global/patterns/nexus-prune-horizon-formula-0965e7ba.md', 'global/patterns/nexus-prune-horizon-formula-eb38dd6d.md'],
  ['global/context/nexus-init-stop-hook-auto-setup-17d02f1e.md', 'global/context/nexus-init-stop-hook-auto-setup-54e4653e.md', 'projects/nexus/context/nexus-init-stop-hook-writes-script-auto-6e01c358.md', 'projects/nexus/context/nexus-init-missing-stop-hook-f993ccfd.md'],
  ['projects/huckleberry-server/context/ctx-huckleberry-3mo-mvp-plan.md', 'projects/huckleberry-server/context/huckleberry-3mo-mvp-plan-39facdb0.md'],
  ['global/patterns/lancedb-data-viewer-image-doesnt-exist-fbb05938.md', 'projects/nexus/context/lancedb-data-viewer-image-doesnt-exist-41b4c4cc.md'],
  ['projects/nexus/context/ctx-domo-cortex-haiku-not-provisioned-1bf80e91.md', 'projects/nexus/context/domo-cortex-authorized-model-sonnet-not-haiku-da8696ed.md'],
  ['projects/nexus/context/ctx-nexus-confidence-field-is-dead-knob.md', 'projects/nexus/context/nexus-confidence-field-live-extract-assigns-scale-5f8ee871.md', 'global/patterns/extract-confidence-assignment-scale-41d8a384.md'],
];

async function filesBelow(dir: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return []; }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(path));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path);
  }
  return files;
}

const memoryFiles = [
  ...await filesBelow(join(vaultPath, 'global')),
  ...await filesBelow(join(vaultPath, 'projects')),
];
let changed = false;

const artifact = join(vaultPath, 'projects/nexus/context/temporary-wiki-link-live-test-9a3cb52e.md');
try {
  await stat(artifact);
  console.log(`delete ${artifact}`);
  if (apply) await unlink(artifact);
  changed = true;
} catch { /* already absent */ }

for (const file of memoryFiles) {
  if (file === artifact) continue;
  const raw = await readFile(file, 'utf-8');
  const parsed = matter(raw);
  const stripped = parsed.content.replace(/\n## Related\n[\s\S]*?(?=\n## |$)/g, '').trimEnd();
  if (stripped !== parsed.content.trimEnd()) {
    console.log(`strip related links ${file}`);
    if (apply) await writeFile(file, matter.stringify(stripped, parsed.data), 'utf-8');
    changed = true;
  }
}

for (const [clusterIndex, relatives] of clusters.entries()) {
  const members = [];
  for (const relative of relatives) {
    const path = join(vaultPath, relative);
    try {
      const raw = await readFile(path, 'utf-8');
      members.push({ path, parsed: matter(raw), mtime: (await stat(path)).mtimeMs });
    } catch { /* missing member */ }
  }
  if (members.length < 2) continue;

  const keeper = clusterIndex === clusters.length - 1
    ? members.toSorted((a, b) => b.mtime - a.mtime)[0]
    : members.toSorted((a, b) => b.parsed.content.length - a.parsed.content.length)[0];
  const losers = members.filter((member) => member !== keeper);
  const additions = losers
    .map((member) => member.parsed.content.trim())
    .filter((content) => content && !keeper.parsed.content.includes(content));
  const number = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  keeper.parsed.data.weight = Math.max(...members.map((member) => number(member.parsed.data.weight, 0.5)));
  keeper.parsed.data.confidence = Math.max(...members.map((member) => number(member.parsed.data.confidence, 1)));
  keeper.parsed.data.access_count = members.reduce((sum, member) => sum + number(member.parsed.data.access_count, 0), 0);
  const mergedContent = [keeper.parsed.content.trim(), ...additions].join('\n\n').trim();

  console.log(`merge ${losers.map((member) => member.path).join(', ')} -> ${keeper.path}`);
  if (apply) {
    await writeFile(keeper.path, matter.stringify(mergedContent, keeper.parsed.data), 'utf-8');
    await Promise.all(losers.map((member) => unlink(member.path)));
  }
  changed = true;
}

for (const file of memoryFiles) {
  try {
    const body = matter(await readFile(file, 'utf-8')).content;
    if (Buffer.byteLength(body, 'utf-8') > 1500) console.log(`large memory (${Buffer.byteLength(body, 'utf-8')} bytes): ${file}`);
  } catch { /* deleted during apply */ }
}

if (apply && changed) {
  const memories = await listMemories();
  await rebuildIndex(vaultPath, memories);
  console.log(`rebuilt embedding index for ${memories.length} memories`);
}

console.log(apply ? 'cleanup applied' : 'dry run only; pass --apply to write changes');
