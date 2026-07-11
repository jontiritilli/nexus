# Retrieval Integrity: Review Remediation

Follow-up plan for branch `fix/retrieval-integrity` in `/Users/jon.tiritilli/dev/nexus`. A code review of the branch confirmed 10 findings. This plan fixes them in 5 commits on the same branch. It is self-contained; do not assume prior context. Read the whole document before starting.

## Environment

- Repo: `/Users/jon.tiritilli/dev/nexus`. Build `pnpm build` (tsc). Tests `pnpm test` (Vitest). Type check `pnpm type-check`.
- Live vault (user data, NOT in repo): `/Users/jon.tiritilli/obsidian/nexus`. 117 memories under `global/`, `projects/`, `episodes/`. Already tiered; no flat-root files.
- The vault index is LanceDB, wrapped by `src/embeddings.ts` (`upsertEmbedding`, `removeEmbedding`, `searchSimilar`, `rebuildIndex`, `memoryEmbedText`).
- A shell hook pipes Bash output through a compressor called tok. When you need raw output (diffs, file dumps), prefix with `tok proxy`, e.g. `tok proxy git diff`. Prefer the Read/Grep tools over Bash for reading files.
- Baseline: `pnpm test` and `pnpm type-check` pass on the branch head. Confirm before starting.

## Confirmed findings (fix all 10)

| # | Location | Problem |
|---|----------|---------|
| 1 | src/migrate.ts:57 | id backfill assigns UUIDs but never reindexes; LanceDB rows stay keyed by old filename-stem ids. Semantic retrieval silently drops them (src/context.ts:20-21) |
| 2 | src/vault.ts:570 | 25% relative floor compares multiplied scores (weight x tier x recency, up to 7.5x spread), so equally keyword-relevant memories get evicted |
| 3 | src/vault.ts:559 | absolute floor (termScore >= 2 unless structured hit) blanks single-occurrence rare-term queries |
| 4 | src/vault.ts:263 | write paths (touchMemory, applyFeedback, updateMemory) re-serialize on-disk `.nan` through raw gray-matter round-trips |
| 5 | src/vault.ts:551 | unparseable non-empty date strings make recencyMul NaN, score NaN, memory silently dropped |
| 6 | migrations/2026-07-retrieval-integrity-cleanup.ts | Related-strip pass rewrites files (bumping mtime) before the merge pass picks keepers by mtime/length, so --apply can delete a different file than --dry-run reported |
| 7 | scripts/remove-wikilinks.mjs | destructive by default, greedy strip to EOF, ignores NEXUS_VAULT_PATH, no index rebuild; wholly subsumed by the dated retrieval-integrity migration |
| 8 | src/migrate.ts:41 | --dry-run repair counts exclude flat-root files (not yet moved into scanned dirs); CLI prints no dry-run marker |
| 9 | src/vault.ts:537 | tag boost accrues per matching tag per term with no cap (main gave flat +3 per term); untested behavior change |
| 10 | src/vault.ts:522 | memory type dropped from scoring haystack; type-worded queries ('decision', 'preference') lose recall vs main |

Line numbers are as of branch head commit c1e92f1. Re-locate by symbol if drifted.

## Commit 1: single sanitized write path and date guards

`fix(vault): centralize frontmatter writes and guard invalid dates`

Fixes findings 4 and 5.

1. Add one write chokepoint in src/vault.ts:

```ts
function sanitizeFrontmatter(data: Record<string, unknown>): void {
  data.weight = finiteNumber(data.weight, 0.5);
  data.confidence = finiteNumber(data.confidence, 1.0);
  data.access_count = finiteNumber(data.access_count, 0);
}

async function writeMemoryFile(filePath: string, content: string, data: Record<string, unknown>): Promise<void> {
  sanitizeFrontmatter(data);
  await writeFile(filePath, matter.stringify(content, data), 'utf-8');
}
```

`finiteNumber` already exists in this file (added earlier on this branch, around line 286). Route every gray-matter write in vault.ts through `writeMemoryFile`: touchMemory, applyFeedback, updateMemory, decayAllMemories. Grep for `matter.stringify` to catch them all. This heals on-disk `.nan` on the next write instead of preserving it.

2. Guard the arithmetic that feeds writes. In touchMemory and applyFeedback, replace `parsed.data.weight ?? 0.5` style reads with `finiteNumber(parsed.data.weight, 0.5)`. NaN is not nullish; `??` passes it through.

3. Date guards. Add to vault.ts:

```ts
function finiteDateMs(v: unknown): number | null {
  if (typeof v !== 'string' || !v) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
}
```

Use it in searchMemories for the recency calculation: `const ms = finiteDateMs(m.last_accessed) ?? finiteDateMs(m.created); const daysSince = ms === null ? 365 : (now - ms) / 86400000;`. Also use it in decayAllMemories where `last_decayed`/`created` are parsed (that code already has a finite check; converge it on this helper).

Tests (src/vault.test.ts):
- Memory file with `last_accessed: yesterday` (unparseable string) and an exact tag match: searchMemories must return it (regression for finding 5).
- Memory file with `weight: .nan` on disk: call applyFeedback('helpful'), re-read the raw file, assert the stored weight is a finite number (regression for finding 4).
- Same for touchMemory: search for the memory (which triggers touch), wait for the async touch, re-read raw file, assert finite weight. If the fire-and-forget touch is racy in tests, call touchMemory directly.

## Commit 2: scoring corrections

`fix(search): relevance floors on keyword relevance, tag cap, type scoring`

Fixes findings 2, 3, 9, 10. All changes in searchMemories (src/vault.ts).

1. Named constants at module top, replacing the inline literals (the file already does this for REINFORCE_BOOST, DECAY_RATE):

```ts
const BODY_MATCH_CAP = 3;        // max body occurrences counted per term
const ID_TITLE_BOOST = 4;
const TAG_EXACT_BOOST = 12;
const TAG_SUBSTRING_BOOST = 4;
const TYPE_MATCH_BOOST = 2;
const RELATIVE_FLOOR = 0.25;     // vs top result, compared on termScore
```

2. Finding 2: apply the relative floor to `termScore`, not the multiplied score. Sort by the full multiplied score as now, but drop a result only when `result.termScore < topResult.termScore * RELATIVE_FLOOR`. Keep termScore on the scored objects to do this (it is already computed; carry it through). Rationale: weight/tier/recency order results; they must not evict keyword-relevant ones. Record this rationale in the commit message.

3. Finding 3: floor must scale with query length. Replace `termScore >= 2` with `termScore >= Math.min(2, terms.length)`. A single-term query then needs only one hit (rare-token lookups work again); multi-term queries still filter single-incidental-substring noise. Keep the structuredHit exemption.

4. Finding 9: cap tag boost per term. For each term take the best tag match only: `TAG_EXACT_BOOST` if any tag matches exactly, else `TAG_SUBSTRING_BOOST` if any tag contains the term, else 0. Do not accumulate across tags. While here: lowercase tags once per memory before the term loop instead of per (term, tag) pair, and hoist the per-term RegExp compilation out of the per-memory map (compile `terms.map(...)` once per search; this path runs on every UserPromptSubmit hook).

5. Finding 10: restore type matching. If a term matches `m.type` exactly, add `TYPE_MATCH_BOOST` to structuredScore. It counts as a structured hit (a query for 'decision' should surface decision-type memories past the absolute floor).

6. Keep `scoreBreakdown` truthful: include termScore, bodyScore, structuredScore, and the multipliers.

Tests (src/vault.test.ts, extend the existing 'precision-first search ranking' describe block):
- Relative floor: two memories with identical single tag match; one project-tier fresh weight 1.0, one global stale weight 0.1. Both must be returned (regression for finding 2).
- Single rare term: memory whose body contains 'zx9qframble' once, nowhere else in the vault, no tag/id/title hit. Query 'zx9qframble' returns it (regression for finding 3).
- Tag cap: memory A tagged [name, rename, namespace], memory B tagged [name] with the term also in its body twice. Query 'name': assert A does not outrank B purely on tag stuffing (pin the per-term best-match-only rule by asserting A and B structured contributions are equal).
- Type: vault with one decision-type memory whose body and tags lack the word 'decision'. Query 'decision' returns it.
- Multi-term noise still filtered: 5-term query where a large memory matches one term once in body only; assert it is dropped.

## Commit 3: migrate reindex and honest dry-run

`fix(migrate): rebuild index after id repair and label dry runs`

Fixes findings 1 and 8. Files: src/migrate.ts, src/cli/index.ts.

1. Finding 1: track whether repairMemories changed any `id` field. After a non-dry-run migrate() where ids changed, rebuild the vector index: read all memories (readAllMemories from vault.ts) and call `rebuildIndex(vaultPath, memories)` from src/embeddings.ts. A full rebuild is correct here; per-row surgery would have to delete stem-keyed rows it cannot enumerate. Print `Rebuilt vector index (N memories)`.
2. Finding 8, counts: make repairMemories operate on an explicit file list. migrate() builds the list as: all files under global/ and projects/ PLUS, in dry-run only, the flat-root files that a real run would move (the repair checks are pure frontmatter checks; current path does not matter). Dry-run counts then match a real run.
3. Finding 8, marker: in src/cli/index.ts, when `--dry-run` is set, prefix output lines with `[dry-run]` and print `Dry run: no files were written.` at the end. Never print `Done. N migrated` in dry-run.

Tests (src/migrate.test.ts):
- Temp vault with a flat-root legacy file missing id and weight. Assert dry-run repair counts equal real-run repair counts.
- After a real run that backfills an id, assert rebuildIndex was invoked (extract the rebuild into an injectable/spied function, or assert against the LanceDB table contents if the test harness already supports it; follow whatever pattern src/extract.test.ts uses for stubbing embeddings).

## Commit 4: cleanup script safety

`fix(scripts): decide merges before writing, delete remove-wikilinks.mjs`

Fixes findings 6 and 7 plus the Node compat hazard. Files: `migrations/2026-07-retrieval-integrity-cleanup.ts`, `scripts/remove-wikilinks.mjs`.

1. Finding 7: delete scripts/remove-wikilinks.mjs. It is subsumed by the dated retrieval-integrity migration and is hazardous (writes by default, greedy strip to EOF, ignores NEXUS_VAULT_PATH, no index rebuild). Its one-time purpose (the db1fdc0 wikilink refactor) has been served. Note the deletion rationale in the commit message.
2. Finding 6: restructure the dated retrieval-integrity migration into decide-then-act phases:
   - Phase 1 (read only): read every file once, capture original mtime, original content, parsed frontmatter, stripped body, and body byte length computed from the stripped form. No writes.
   - Phase 2 (plan): compute all decisions from phase 1 data: which files need Related stripping, keeper per duplicate cluster (mtime and length from ORIGINAL stats), files to delete, large-memory flags.
   - Phase 3 (report): print the full plan. Dry-run stops here.
   - Phase 4 (apply): execute the printed plan exactly. Because decisions were made in phase 2, --apply does what --dry-run showed, by construction.
3. Replace the positional keeper policy (`clusterIndex === clusters.length - 1`) with an explicit per-cluster field: `{ policy: 'newest' | 'richest', members: [...] }`. The confidence trio is `newest`; the rest are `richest`.
4. Replace `members.toSorted(...)` with `[...members].sort(...)`. package.json declares engines node >=18; toSorted requires 20.
5. Reuse the shared sanitizer from vault.ts instead of the local `number()` helper (Commit 5 exports it; if implementing commits in order, do this here with a local import of `finiteNumber` once Commit 5 lands, or just land Commit 5 first. Either order is fine as long as the final state has one sanitizer).

Tests: scripts/ is not under vitest; verification is behavioral. Create a throwaway temp vault (copy a handful of real-shaped files), run the script dry-run, snapshot the printed plan, run --apply, verify the surviving files match the plan exactly, including a case where a cluster loser contains a `## Related` block (the finding 6 trigger). Do this manually and paste the session into the PR description. Also confirm `pnpm type-check` still passes and consider adding scripts/ to a tsconfig check if cheap (do not block on it).

## Commit 5: shared helpers and extract parallelism

`refactor: dedupe sanitizer, walker, id generation; parallelize extract dedup`

Cleanup from the review. No behavior changes except extract latency.

1. Export `finiteNumber` from src/vault.ts. Use it in src/migrate.ts (replacing the inline `typeof ... !== 'number' || !Number.isFinite(...)` checks) and the dated retrieval-integrity migration (replacing `number()`).
2. Export one recursive markdown walker from src/vault.ts (the scanDir logic, with the `_`-prefix skip rule). Use it in src/migrate.ts (`markdownFiles`) and the dated retrieval-integrity migration (`filesBelow`). Delete the local copies. Keep the `_` skip rule everywhere; it protects `_lancedb`.
3. In src/migrate.ts, replace direct `randomUUID()` with `generateId()` exported from src/vault.ts (it exists; check the export, add if private).
4. In src/extract.ts, run the per-memory dedup checks concurrently: `const dedupResults = await Promise.all(memories.map(m => isSimilarToExisting(...)))`, then iterate saves sequentially using the precomputed results. Note in a comment that intra-batch duplicates are not caught either way because saveMemory's embedding upsert is fire-and-forget.
5. Optional, only if quick: the redundant `Number.isFinite(newWeight)` guard in decayAllMemories (dead after Commit 1's sanitization) can be deleted; the test-harness duplication in vault.test.ts can be folded into a `withTempVault` helper. Skip both if they cause churn.

Tests: existing suites must pass unchanged (this commit is behavior-preserving). Add one extract test asserting dedup results are applied per-memory correctly when the stub returns a mix of hit and miss.

## Final verification

1. `pnpm test`, `pnpm type-check` pass.
2. `pnpm build`, then against the live vault:
   - `node dist/index.js migrate --dry-run`: output carries `[dry-run]` markers; counts reflect the ~21 weight and ~22 id repairs if not yet applied (if a previous migrate already ran, counts may be 0; check `grep -rl 'weight: .nan' /Users/jon.tiritilli/obsidian/nexus --include='*.md' | wc -l` first to know the expected state).
   - Real `node dist/index.js migrate` (only if the dry-run counts are nonzero): afterwards the `.nan` grep returns 0 AND the output shows the index rebuild line.
   - `echo '{"prompt":"what is my name"}' | node dist/index.js context --hook`: includes the Jon Tiritilli identity memory (`ctx-jon-role`).
   - `node dist/index.js search tiritilli` (single rare term): returns the identity memory, not empty.
   - A semantic check after migrate: use the MCP tool or `node dist/index.js` similar-memories path to confirm vector hits resolve to memories (no silently dropped ids).
3. Run `migrations/2026-07-retrieval-integrity-cleanup.ts` in dry-run mode against the live vault. Present the plan output to the user. Do NOT run --apply; the user reviews first.
4. Do not commit without showing the user the final diff summary. Do not push without printing a PR title and description.

## Out of scope

- Retuning SIMILARITY_THRESHOLD (0.90 is measurement-backed; see commit c791929's message).
- The context.ts hybrid keyword+vector merge beyond what finding 1 requires.
- Boost value retuning beyond the structural fixes above. The constants are now named; tuning is a later pass with the user.
