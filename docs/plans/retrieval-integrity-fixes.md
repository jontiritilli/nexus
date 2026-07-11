# Retrieval Integrity Fixes

Implementation plan for a single branch, `fix/retrieval-integrity`, with one commit per section. Written to be executed by an agent with no prior context. Read this whole document before starting.

## Background

A live retrieval test exposed a hard failure: the vault contains a memory answering "what is the user's name" (`global/context/ctx-jon-role.md`, tagged `identity`, `name`, `role`), but `searchMemories("user name Jon Jonathan preferred name")` returned five unrelated project memories and never surfaced it. Investigation found five distinct problems, all verified against the code and the live vault.

### Environment

- Repo: `/Users/jon.tiritilli/dev/nexus` (TypeScript, built with `pnpm build` which runs `tsc`; tests are Vitest via `pnpm test`)
- Live vault (user data, NOT in this repo): `/Users/jon.tiritilli/obsidian/nexus`
- Installed binary: `/Users/jon.tiritilli/.local/bin/nexus` runs `dist/index.js`
- Vault layout: `global/<type>/*.md`, `projects/<project>/<type>/*.md`, `episodes/YYYY-MM/*.md`. Memories are markdown with YAML frontmatter parsed by `gray-matter`.
- 117 memories at time of writing. 21 have `weight: .nan` in frontmatter. 22 are missing the `id:` frontmatter field (legacy, pre-UUID schema).

### Verified root causes

**Bug A: decay writes NaN weights.** `parseMemoryFile` (src/vault.ts:294) defaults a missing `created` field to `''`. `decayAllMemories` (src/vault.ts:664-666) computes `new Date('').getTime()`, which is NaN. `NaN < MIN_DECAY_INTERVAL_HOURS` is false, so the memory is not skipped; `m.weight * Math.pow(DECAY_RATE, NaN)` is NaN; `Math.max(0.1, NaN)` is NaN; NaN is written to frontmatter as `.nan`. On the next parse, `d.weight ?? 0.5` (src/vault.ts:297) does not repair it because NaN is not nullish. In `searchMemories`, `weightMul = 0.5 + NaN` makes the whole score NaN, and `.filter((m) => m.score > 0)` (src/vault.ts:547) silently drops the memory. This is exactly why `ctx-jon-role` is invisible to search. The 22 legacy files missing `id`/`created` are the population that got corrupted.

**Bug B: ranking rewards bulk.** `termScore` (src/vault.ts:520-527) counts every substring occurrence of every query term across the whole content body, unbounded. A 2KB architecture memory matches "name" via `moduleNameMapper` and "jon" via `users/jon.tiritilli/...` branch names, beating a small memory with an exact `name` tag (tag boost is only +3, id boost +2).

**Bug C: no relevance floor.** Results only need `score > 0` (src/vault.ts:547), so a query with zero relevant memories still returns `limit` results of noise, which the UserPromptSubmit hook then injects into the session.

**Bug D: extract dedup misses duplicates.** `extract()` checks `isSimilarToExisting` (src/extract.ts:241-256, threshold 0.85 cosine) before saving, but the vault has at least five duplicate clusters (listed in Commit 6). Three suspected contributors, in likelihood order: (1) the dedup check embeds raw `m.content` while the index stores `memoryEmbedText(memory)` output (see src/vault.ts:223), an asymmetry that depresses similarity scores; (2) 0.85 is too strict for same-fact-different-phrasing; (3) `isSimilarToExisting` swallows all errors and returns null, so an unavailable index means "no duplicate" and a silent save. Note `searchSimilar` (src/embeddings.ts:117-121) already converts LanceDB squared L2 distance to cosine similarity; the score semantics are correct.

**Bug E: vault cruft.** Test artifact `projects/nexus/context/temporary-wiki-link-live-test-9a3cb52e.md` was never removed. Legacy memories carry large `## Related` wikilink blocks (one has 24 links) that inflate every retrieval, despite the recorded decision (`projects/nexus/decisions/vector-retrieval-replaces-generated-wiki-links-c5217fad.md`) that vector retrieval replaces generated wiki links.

## Branch

```bash
cd /Users/jon.tiritilli/dev/nexus
git checkout main && git pull
git checkout -b fix/retrieval-integrity
```

Run `pnpm install` if needed. Confirm a clean baseline before starting: `pnpm test` and `pnpm type-check` must pass.

## Commit 1: harden numeric frontmatter parsing

`fix(vault): sanitize non-finite numeric frontmatter on parse`

In `parseMemoryFile` (src/vault.ts, around line 285), replace the nullish-coalescing defaults for `weight`, `confidence`, and `access_count` with finite-number guards:

```ts
const num = (v: unknown, dflt: number) =>
  typeof v === 'number' && Number.isFinite(v) ? v : dflt;
// ...
access_count: num(d.access_count, 0),
confidence: num(d.confidence, 1.0),
weight: num(d.weight, 0.5),
```

This makes every read path (search, context hook, list, decay) self-healing against `.nan` values already on disk.

Tests (src/vault.test.ts): write a temp memory file with `weight: .nan` in frontmatter, parse it, assert `weight === 0.5`. Repeat for a string weight and a missing weight. Then assert `searchMemories` returns such a memory when its tag matches the query (regression for the invisible `ctx-jon-role` case).

Verify: `pnpm test`, `pnpm type-check`, `pnpm lint` if a lint script exists (check package.json; if absent skip).

## Commit 2: fix the decay NaN generator

`fix(vault): skip decay when timestamps are missing or invalid`

In `decayAllMemories` (src/vault.ts:649-695):

1. Compute `lastDecayed` defensively: if neither `m.last_decayed` nor `m.created` parses to a finite timestamp, treat the memory as never decayed. Set `last_decayed` to now, write that back, do not touch the weight, and count it as skipped.
2. After computing `newWeight`, guard with `Number.isFinite(newWeight)`; if not finite, skip the write and increment skipped. This is a belt-and-suspenders check; Commit 1 should already prevent NaN inputs.

Tests (src/vault.test.ts): temp vault with a memory whose frontmatter has no `created` and no `last_decayed`. Run `decayAllMemories`. Assert the weight on disk is unchanged and finite, and `last_decayed` is now set. Second test: memory with valid timestamps decays normally (weight decreases, stays >= 0.1).

## Commit 3: repair migration for legacy memories

`feat(migrate): repair NaN weights and backfill missing frontmatter`

src/migrate.ts already exists; extend it (follow its existing structure and however it is wired into the CLI in src/cli/index.ts). Add a repair pass that walks all memories and rewrites files where:

- `weight` is not a finite number: set 0.5
- `confidence` is not a finite number: set 1.0
- `id` is missing: generate a UUID (match how saveMemory generates ids)
- `created` is missing or unparseable: set to file mtime (`fs.stat`), ISO format
- `last_decayed` / `last_accessed` missing: set to the repaired `created`

Support `--dry-run` (print what would change, write nothing). Print a per-field summary count. Preserve all other frontmatter untouched (use gray-matter read-modify-write like `applyFeedback` does).

Tests (extend the migrate tests if present, else create src/migrate.test.ts): temp vault with one corrupted file (`.nan` weight, no id, no created) and one healthy file. Run repair. Assert corrupted file is fixed on disk, healthy file byte-identical, dry-run mode writes nothing.

## Commit 4: precision-first ranking and a relevance floor

`fix(search): cap body-match scoring, boost tag matches, add relevance floor`

In `searchMemories` (src/vault.ts:480-553):

1. Cap body occurrences per term: `termScore += Math.min(count, 3)` instead of the raw count. This stops mega-memories from winning on bulk.
2. Raise structured-field boosts so they dominate body noise: exact tag match (`t.toLowerCase() === term`) +8, substring tag match +4, id/title match +4. Check `m.title` as well as `m.id` (title is optional on the Memory type).
3. Relevance floor, two parts:
   - Absolute: drop results with `termScore < 2` unless the memory had at least one tag/id/title hit. A single incidental substring in a 2KB body is not relevance.
   - Relative: after sorting, drop results scoring below 25% of the top result's score.
4. Keep `scoreBreakdown` in sync with any new components so `--explain` output stays truthful.

The exact boost constants are a starting point; tune them against the acceptance test below before committing, and record final values in the commit message.

Tests (src/vault.test.ts): temp vault with (a) a short memory tagged `name`, `identity` containing "The user's full name is Jon Tiritilli", and (b) a long memory containing many incidental "name"/"jon" substrings (paste realistic filler with `moduleNameMapper`, `users/jon.tiritilli/branch` strings). Assert query "user name" ranks (a) first. Assert a query matching nothing relevant (e.g. "kubernetes ingress") returns an empty array, not filler. Also check src/context.ts and src/context.test.ts: the hook retrieval path must inject nothing when search returns nothing (verify current behavior handles an empty result; fix and test if it prints an empty scaffold).

Note: commit 61e5a9f introduced hybrid keyword + vector search matching the hook retrieval path. Read src/context.ts before changing scoring so the keyword-side changes stay consistent with how the hook merges vector results.

## Commit 5: make extract dedup actually catch duplicates

`fix(extract): symmetric dedup embedding, tuned threshold, no silent failures`

In src/extract.ts:

1. Fix the embedding asymmetry: `isSimilarToExisting` currently embeds raw `m.content` (line 247) while the index stores `memoryEmbedText(memory)` output. Build the candidate text the same way the index does: import `memoryEmbedText` from vault (or its home module; find with grep) and pass a synthetic memory shape (title, tags, content) matching what saveMemory would produce.
2. Stop swallowing errors: in the catch block, log via the module's existing `log()` helper (`dedup check failed, saving anyway: <err>`). Keep the save-anyway behavior; a broken index should not block extraction, but it must be visible in `~/.nexus/extract.log`.
3. Tune the threshold empirically before picking a value. The live vault has known duplicate pairs; embed both sides and print similarity:
   - `global/patterns/nexus-prune-horizon-formula-0965e7ba.md` vs `nexus-prune-horizon-formula-eb38dd6d.md`
   - `global/context/nexus-init-stop-hook-auto-setup-17d02f1e.md` vs `-54e4653e.md`
   - `projects/huckleberry-server/context/ctx-huckleberry-3mo-mvp-plan.md` vs `huckleberry-3mo-mvp-plan-39facdb0.md`
   Write a throwaway script (do not commit it) that loads each pair, runs `embed()` on the `memoryEmbedText` form, and prints cosine similarity. Set `SIMILARITY_THRESHOLD` just below the lowest true-duplicate score, but not below 0.70. Record the measured similarities in the commit message.
4. When a duplicate is detected, keep the existing skip behavior but log both ids and the similarity score.

Tests (src/extract.test.ts exists; extend it): mock/stub the embedding layer (see how existing tests handle it) to return a controlled similarity, assert skip above threshold and save below it, and assert the dedup-failure path logs rather than silently passing.

## Commit 6: one-time vault cleanup script

`chore(vault): add cleanup script for legacy cruft and duplicate clusters`

Add a dated migration, now located at `migrations/2026-07-retrieval-integrity-cleanup.ts` and runnable with `pnpm tsx migrations/2026-07-retrieval-integrity-cleanup.ts`. The script takes the vault path from the same config resolution the CLI uses. Actions:

1. Delete `projects/nexus/context/temporary-wiki-link-live-test-9a3cb52e.md`.
2. Strip `## Related` sections (the heading and its wikilink list through end-of-file or next heading) from all memory bodies. Rationale is recorded in the vault decision `vector-retrieval-replaces-generated-wiki-links-c5217fad`.
3. Merge the duplicate clusters listed below. Merge policy: keep the file with the richer content (or the `ctx-`/manually-authored one when equivalent), fold in any facts unique to the duplicates, take the max weight and max confidence of the cluster, sum access_count, then delete the losers. Print each merge.
   - `global/patterns/nexus-prune-horizon-formula-{0965e7ba,eb38dd6d}.md`
   - `global/context/nexus-init-stop-hook-auto-setup-{17d02f1e,54e4653e}.md` plus near-duplicates `projects/nexus/context/nexus-init-stop-hook-writes-script-auto-6e01c358.md` and `projects/nexus/context/nexus-init-missing-stop-hook-f993ccfd.md`
   - `projects/huckleberry-server/context/ctx-huckleberry-3mo-mvp-plan.md` and `.../huckleberry-3mo-mvp-plan-39facdb0.md`
   - `global/patterns/lancedb-data-viewer-image-doesnt-exist-fbb05938.md` and `projects/nexus/context/lancedb-data-viewer-image-doesnt-exist-41b4c4cc.md`
   - `projects/nexus/context/ctx-domo-cortex-haiku-not-provisioned-1bf80e91.md` and `projects/nexus/context/domo-cortex-authorized-model-sonnet-not-haiku-da8696ed.md`
   - Confidence-field trio: `projects/nexus/context/ctx-nexus-confidence-field-is-dead-knob.md`, `projects/nexus/context/nexus-confidence-field-live-extract-assigns-scale-5f8ee871.md`, `global/patterns/extract-confidence-assignment-scale-41d8a384.md`. These may be evolution rather than duplication (dead knob vs live field). If content conflicts, keep the newest as authoritative and delete the contradicted ones.
4. Flag (print, do not delete) memories over 1500 bytes of body as candidates the user should move to repo docs, notably `projects/huckleberry-server/context/ctx-huckleberry-project-overview.md`.
5. After any writes, call the embedding index rebuild (see `rebuildIndex` in src/embeddings.ts) so the vector index matches the vault.

Default to dry-run; require an explicit `--apply` flag to write. The commit contains only the script. Running it against the live vault is a post-merge step for the user (see final checklist), because it destructively edits personal data outside this repo.

Tests: none required for a scripts/ utility, but it must pass `pnpm type-check`.

## Final verification (after all commits, before push)

1. `pnpm test` and `pnpm type-check` pass.
2. `pnpm build`, then run the repair against the live vault:
   - `node dist/index.js migrate --dry-run` (or the repair subcommand name you chose): expect roughly 21 weight repairs and 22 id backfills.
   - Run it for real, then `grep -rl 'weight: .nan' /Users/jon.tiritilli/obsidian/nexus --include='*.md' | wc -l` must print 0.
3. Acceptance test for the original failure, using the built CLI against the live vault:
   - `node dist/index.js search "user name"` (check the actual search subcommand syntax in src/cli/index.ts): `ctx-jon-role` must be the top result.
   - `node dist/index.js search "kubernetes ingress"` (or any term absent from the vault): must return no results rather than noise.
4. `echo '{"prompt":"what is my name"}' | node dist/index.js context --hook`: output must include the Jon Tiritilli identity memory and must not include the Huckleberry architecture overview.
5. `node dist/index.js decay --dry-run` (check flag support; if decay has no dry-run, run it, it is now safe): no NaN regressions afterward, re-run the grep from step 2.
6. Run `migrations/2026-07-retrieval-integrity-cleanup.ts` without `--apply` and eyeball the merge plan. Do NOT `--apply` without the user reviewing the dry-run output.
7. Push the branch and print a PR title and description (repo convention: conventional commits, branch style `fix/...`).

## Out of scope

- Changing the extraction LLM prompt or model.
- Vector search internals beyond the dedup path (LanceDB schema stays thin per the recorded decision: id, vector, type, tier, project, filePath).
- The 20-hour decay interval, 0.995 decay rate, and prune horizon formula: unchanged.
- Post-cleanup policy for mega-memories (step 4 of the cleanup script only flags them).
