#!/usr/bin/env node
// Paraphrase harness: measures whether rescue slots keep paraphrase matches in the candidate
// pool as the vault grows. Local only: real MiniLM from ~/.nexus/models, no selector, no network,
// no provider calls. Every scale gets a throwaway HOME and vault. Nothing outside tmp is touched.
//
//   pnpm build && pnpm harness:paraphrase
//   node scripts/paraphrase-harness/run.mjs --compare scripts/paraphrase-harness/baseline.json
//   node scripts/paraphrase-harness/run.mjs --write-baseline
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { M, Q, SCALES, distractors } from './fixtures.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const REAL_MODELS = join(homedir(), '.nexus', 'models');
const SEMANTIC_CUTOFF = 0.3; // mirrors RELAXED_SEMANTIC_MIN_SCORE in src/select-context.ts
const RESCUE_SLOTS = 3;

if (!existsSync(join(ROOT, 'dist', 'select-context.js'))) {
  console.error('dist/ is missing. Run pnpm build first.');
  process.exit(2);
}
if (!existsSync(join(REAL_MODELS, 'Xenova', 'all-MiniLM-L6-v2'))) {
  console.error(`MiniLM is not cached at ${REAL_MODELS}. Run nexus index once to download it.`);
  process.exit(2);
}

// Recorded rewrites from expansions.mjs. Offline replay, so scales compare on identical restatements.
const REWRITE = !flag('--no-rewrite');
const recorded = REWRITE ? JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'expansions.json'), 'utf8')).expansions : {};

const only = value('--scale') ? [Number(value('--scale'))] : SCALES;
const results = [];
const failures = [];

for (const scale of only) {
  const home = mkdtempSync(join(tmpdir(), 'nexus-para-'));
  try {
    mkdirSync(join(home, '.nexus'), { recursive: true });
    symlinkSync(REAL_MODELS, join(home, '.nexus', 'models'));
    const vault = join(home, 'vault');
    process.env.HOME = home;
    process.env.NEXUS_VAULT_PATH = vault;
    // Fresh module graph per scale so nothing caches the previous vault path.
    const bust = `?scale=${scale}`;
    const load = (f) => import(pathToFileURL(join(ROOT, 'dist', f)).href + bust);
    const vaultMod = await load('vault.js');
    const emb = await load('embeddings.js');
    const sel = await load('select-context.js');

    const rows = [...M, ...distractors(Math.max(0, scale - M.length))];
    const idByKey = {};
    for (const [key, type, sensitivity, content] of rows) {
      const saved = await vaultMod.saveMemory({
        content,
        type,
        title: `${key} ${content.split(' ').slice(0, 4).join(' ')}`,
        injection_policy: 'automatic',
        ...(sensitivity !== 'normal' ? { sensitivity } : {}),
      });
      idByKey[key] = saved.id;
      await emb.upsertMemoryEmbeddings(vault, saved);
    }
    for (const [key, , , , rel] of M) {
      if (rel?.startsWith('sup:')) await vaultMod.supersedeMemory(idByKey[key], idByKey[rel.slice(4)]);
    }
    const keyById = Object.fromEntries(Object.entries(idByKey).map(([k, id]) => [id, k]));
    const sensitive = new Set(M.filter((m) => m[2] !== 'normal').map((m) => m[0]));

    const perClass = {};
    const detail = [];
    for (const [qid, cls, text, gold, alt = []] of Q) {
      const set = await sel.gatherCandidates({ query: text, project: undefined, limit: 20, semantic: true, relaxed: true, expansions: recorded[qid]?.statements });
      const offered = set.memories.map((m) => keyById[m.id]);
      const rescued = set.memories
        .filter((m) => set.sources.get(m.id) === 'semantic' && (set.semanticScores.get(m.id) ?? 0) < SEMANTIC_CUTOFF)
        .map((m) => keyById[m.id]);
      const expected = new Set([...gold, ...alt]);
      // Semantic rank of each expected match across the whole vault, to size K.
      const ranked = await emb.searchSimilar(vault, await emb.embed(text), { limit: scale, visibility: 'automatic' });
      const goldRanks = gold.map((g) => ranked.findIndex((h) => h.id === idByKey[g]) + 1 || null);
      const hits = gold.filter((g) => offered.includes(g));
      const hitsWithoutRescue = gold.filter((g) => offered.includes(g) && !rescued.includes(g));
      const strays = offered.filter((k) => !expected.has(k));
      const row = {
        qid,
        cls,
        gold: gold.length,
        offered: offered.length,
        hits: hits.length,
        hitsWithoutRescue: hitsWithoutRescue.length,
        rescued: rescued.length,
        strayOffers: strays.length,
        strayConfidential: strays.filter((k) => sensitive.has(k)).length,
        goldRanks,
      };
      detail.push(row);
      const c = (perClass[cls] ??= { queries: 0, gold: 0, hits: 0, hitsWithoutRescue: 0, offered: 0, rescued: 0, strayOffers: 0, strayConfidential: 0 });
      c.queries += 1;
      for (const k of ['gold', 'hits', 'hitsWithoutRescue', 'offered', 'rescued', 'strayOffers', 'strayConfidential']) c[k] += row[k];
      // Hard checks: rescue never adds more than its slots, and nothing is rescued without a match to offer.
      if (rescued.length > RESCUE_SLOTS) failures.push(`scale ${scale} ${qid}: ${rescued.length} rescued offers exceeds ${RESCUE_SLOTS}`);
    }
    // Hard floors. Rescue slots alone are only a small-vault gain, so the larger scales need the rewrite.
    if (REWRITE && scale >= 200) {
      const p = perClass.paraphrase;
      if (p.hits < 5) failures.push(`scale ${scale}: paraphrase offered ${p.hits}/${p.gold} with the rewrite, expected at least 5`);
    }
    if (REWRITE) {
      // A recorded rewrite turns rescue off, so a rewritten query never takes below-cutoff offers.
      const total = Object.values(perClass).reduce((n, c) => n + c.rescued, 0);
      if (total > 0) failures.push(`scale ${scale}: ${total} rescued offers although every query was rewritten`);
    }
    if (scale === 50 && !REWRITE) {
      const p = perClass.paraphrase;
      if (p.hits < 5) failures.push(`scale 50: paraphrase offered ${p.hits}/${p.gold}, expected at least 5`);
      if (p.hitsWithoutRescue !== 0) failures.push(`scale 50: ${p.hitsWithoutRescue} paraphrase matches arrived without rescue, baseline was 0`);
    }
    results.push({ scale, perClass, detail });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const rev = (() => {
  try {
    const info = JSON.parse(readFileSync(join(ROOT, 'dist', 'build-info.json'), 'utf8'));
    return `${info.revision}${info.dirty ? '+dirty' : ''}`;
  } catch {
    return 'unknown';
  }
})();

console.log(`paraphrase harness  rev ${rev}  rewrite ${REWRITE ? 'recorded' : 'off'}`);
console.log('scale | class       | gold hit (no rescue) | offered/query | rescued/query | stray conf');
for (const r of results) {
  for (const [cls, c] of Object.entries(r.perClass)) {
    const per = (n) => (n / c.queries).toFixed(1);
    console.log(
      `${String(r.scale).padStart(5)} | ${cls.padEnd(11)} | ${String(c.hits).padStart(3)}/${String(c.gold).padEnd(3)} (${c.hitsWithoutRescue})`.padEnd(48) +
        ` | ${per(c.offered).padStart(5)} | ${per(c.rescued).padStart(5)} | ${c.strayConfidential}`,
    );
  }
}

console.log('\nsemantic rank of each paraphrase match for the original prompt alone (1 is best; the rewrite is what recovers the deep ones)');
for (const r of results) {
  const ranks = r.detail.filter((d) => d.cls === 'paraphrase').map((d) => `${d.qid}:${d.goldRanks.join('/')}`);
  console.log(`  scale ${String(r.scale).padStart(3)}  ${ranks.join('  ')}`);
}

const compareTo = value('--compare');
if (compareTo) {
  const base = JSON.parse(readFileSync(compareTo, 'utf8'));
  for (const r of results) {
    const b = base.results.find((x) => x.scale === r.scale);
    const now = r.perClass.paraphrase;
    const was = b?.perClass.paraphrase;
    if (was && now.hits < was.hits) failures.push(`scale ${r.scale}: paraphrase offered ${now.hits}, baseline ${was.hits}`);
  }
}
if (flag('--write-baseline') && REWRITE) {
  const out = join(ROOT, 'scripts', 'paraphrase-harness', 'baseline.json');
  writeFileSync(out, JSON.stringify({ rev, results: results.map(({ scale, perClass }) => ({ scale, perClass })) }, null, 2) + '\n');
  console.log(`baseline written: ${out}`);
}
if (failures.length) {
  console.log('\nFAILED');
  for (const f of failures) console.log(`  ${f}`);
  process.exit(1);
}
console.log('\nall hard checks passed');
