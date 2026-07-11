import { readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import matter from 'gray-matter';
import { rebuildIndex } from '../src/embeddings.js';
import { finiteNumber, getVaultPath, listMemories, walkMarkdownFiles, writeMemoryFile } from '../src/vault.js';

/**
 * One-time, vault-specific migration.
 *
 * The cluster manifest below names duplicate files confirmed during the July
 * 2026 retrieval-integrity investigation. It is intentionally curated rather
 * than a general deduplication algorithm. Run without flags to review the exact
 * plan. Modify the manifest only after inspecting every proposed member, then
 * rerun the dry-run before using --apply.
 */

const apply = process.argv.includes('--apply');
const vaultPath = await getVaultPath();

const clusters: Array<{ policy: 'newest' | 'richest'; members: string[] }> = [
  { policy: 'richest', members: ['global/patterns/nexus-prune-horizon-formula-0965e7ba.md', 'global/patterns/nexus-prune-horizon-formula-eb38dd6d.md'] },
  { policy: 'richest', members: ['global/context/nexus-init-stop-hook-auto-setup-17d02f1e.md', 'global/context/nexus-init-stop-hook-auto-setup-54e4653e.md', 'projects/nexus/context/nexus-init-stop-hook-writes-script-auto-6e01c358.md', 'projects/nexus/context/nexus-init-missing-stop-hook-f993ccfd.md'] },
  { policy: 'richest', members: ['projects/huckleberry-server/context/ctx-huckleberry-3mo-mvp-plan.md', 'projects/huckleberry-server/context/huckleberry-3mo-mvp-plan-39facdb0.md'] },
  { policy: 'richest', members: ['global/patterns/lancedb-data-viewer-image-doesnt-exist-fbb05938.md', 'projects/nexus/context/lancedb-data-viewer-image-doesnt-exist-41b4c4cc.md'] },
  { policy: 'richest', members: ['projects/nexus/context/ctx-domo-cortex-haiku-not-provisioned-1bf80e91.md', 'projects/nexus/context/domo-cortex-authorized-model-sonnet-not-haiku-da8696ed.md'] },
  { policy: 'newest', members: ['projects/nexus/context/ctx-nexus-confidence-field-is-dead-knob.md', 'projects/nexus/context/nexus-confidence-field-live-extract-assigns-scale-5f8ee871.md', 'global/patterns/extract-confidence-assignment-scale-41d8a384.md'] },
];

interface Snapshot {
  path: string;
  mtime: number;
  parsed: matter.GrayMatterFile<string>;
  stripped: string;
  bodyBytes: number;
}

const files = [
  ...await walkMarkdownFiles(join(vaultPath, 'global')),
  ...await walkMarkdownFiles(join(vaultPath, 'projects')),
];
const snapshots = new Map<string, Snapshot>();
for (const path of files) {
  const raw = await readFile(path, 'utf-8');
  const parsed = matter(raw);
  const stripped = parsed.content.replace(/\n## Related\n[\s\S]*?(?=\n## |$)/g, '').trimEnd();
  snapshots.set(path, {
    path,
    mtime: (await stat(path)).mtimeMs,
    parsed,
    stripped,
    bodyBytes: Buffer.byteLength(stripped, 'utf-8'),
  });
}

const deletes = new Set<string>();
const artifact = join(vaultPath, 'projects/nexus/context/temporary-wiki-link-live-test-9a3cb52e.md');
if (snapshots.has(artifact)) deletes.add(artifact);

const merges: Array<{ keeper: Snapshot; losers: Snapshot[]; content: string; data: Record<string, unknown> }> = [];
for (const cluster of clusters) {
  const resolved = cluster.members.map((relative) => ({ relative, snapshot: snapshots.get(join(vaultPath, relative)) }));
  for (const { relative, snapshot } of resolved) {
    if (!snapshot) console.log(`skipped (missing): ${relative}`);
  }
  const members = resolved
    .map(({ snapshot }) => snapshot)
    .filter((member): member is Snapshot => member !== undefined);
  if (members.length < 2) {
    console.log(`cluster skipped (fewer than 2 members present): ${cluster.members[0]}`);
    continue;
  }
  const keeper = [...members].sort((a, b) =>
    cluster.policy === 'newest' ? b.mtime - a.mtime : b.bodyBytes - a.bodyBytes,
  )[0];
  const losers = members.filter((member) => member !== keeper);
  losers.forEach((loser) => deletes.add(loser.path));
  let merged = keeper.stripped.trim();
  for (const loser of losers) {
    const body = loser.stripped.trim();
    if (body && !merged.includes(body)) merged = `${merged}\n\n${body}`;
  }
  const data = { ...keeper.parsed.data };
  const presentNumbers = (field: string) => members
    .map((member) => member.parsed.data[field])
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const weights = presentNumbers('weight');
  const confidences = presentNumbers('confidence');
  data.weight = weights.length ? Math.max(...weights) : finiteNumber(keeper.parsed.data.weight, 0.5);
  data.confidence = confidences.length ? Math.max(...confidences) : finiteNumber(keeper.parsed.data.confidence, 1);
  data.access_count = members.reduce((sum, member) => sum + finiteNumber(member.parsed.data.access_count, 0), 0);
  const tags: string[] = [];
  const seenTags = new Set<string>();
  for (const member of members) {
    const memberTags = Array.isArray(member.parsed.data.tags) ? member.parsed.data.tags : [];
    for (const tag of memberTags) {
      if (typeof tag !== 'string' || seenTags.has(tag.toLowerCase())) continue;
      seenTags.add(tag.toLowerCase());
      tags.push(tag);
    }
  }
  data.tags = tags;
  merges.push({ keeper, losers, content: merged, data });
}

const mergeKeepers = new Set(merges.map((merge) => merge.keeper.path));
const strips = [...snapshots.values()].filter((snapshot) =>
  !deletes.has(snapshot.path) && !mergeKeepers.has(snapshot.path) && snapshot.stripped !== snapshot.parsed.content.trimEnd(),
);
const large = [...snapshots.values()].filter((snapshot) => !deletes.has(snapshot.path) && snapshot.bodyBytes > 1500);

for (const path of deletes) console.log(`delete ${path}`);
for (const strip of strips) console.log(`strip related links ${strip.path}`);
for (const merge of merges) console.log(`merge ${merge.losers.map((loser) => loser.path).join(', ')} -> ${merge.keeper.path}`);
for (const memory of large) console.log(`large memory (${memory.bodyBytes} bytes): ${memory.path}`);

if (!apply) {
  console.log('dry run only; pass --apply to write changes');
} else {
  for (const strip of strips) await writeMemoryFile(strip.path, strip.stripped, strip.parsed.data);
  for (const merge of merges) await writeMemoryFile(merge.keeper.path, merge.content, merge.data);
  await Promise.all([...deletes].map((path) => unlink(path)));
  try {
    const memories = await listMemories();
    await rebuildIndex(vaultPath, memories);
    console.log(`rebuilt embedding index for ${memories.length} memories`);
    console.log('cleanup applied');
  } catch (error) {
    console.error(`files updated but index rebuild failed: ${error}. Run the index rebuild manually before relying on semantic search.`);
    process.exitCode = 1;
  }
}
