# Retrieval Integrity: Round 3 Remediation

Third pass on branch `fix/retrieval-integrity` in `/Users/jon.tiritilli/dev/nexus`. A second review of the remediation commit (8f235aa) confirmed 10 findings plus several smaller notes. This plan fixes them in 5 commits on the same branch. It is self-contained; do not assume prior context. Read the whole document before starting.

## Environment

- Repo: `/Users/jon.tiritilli/dev/nexus`. Build `pnpm build` (tsc). Tests `pnpm test` (Vitest, 66 passing at branch head). Type check `pnpm type-check`.
- Live vault (user data, NOT in repo, no git history): `/Users/jon.tiritilli/obsidian/nexus`.
- A shell hook pipes Bash output through a compressor called tok. For raw output prefix with `tok proxy`, e.g. `tok proxy git diff c1e92f1 HEAD`. Use a space between refs, not `..` (the two-dot form returned empty through the proxy). Prefer Read/Grep tools over Bash for reading files.
- Key modules: `src/vault.ts` (memory store; `writeMemoryFile`/`sanitizeFrontmatter` are the sanitized write chokepoint, currently private; `finiteNumber`, `walkMarkdownFiles`, `generateId` are exported), `src/migrate.ts` (tier migration + frontmatter repair), `src/embeddings.ts` (LanceDB wrapper), `migrations/2026-07-retrieval-integrity-cleanup.ts` (one-time curated vault cleanup, run via tsx).
- HARD RULE: never run the migration script with `--apply`. Never run destructive commands against the live vault. Dry-run only.
- HARD RULE: do not commit or push without showing the user a summary first. The branch is not on main; stay on it.

## Findings to fix

| # | Location | Problem |
|---|----------|---------|
| 1 | src/vault.ts:184 | saveMemory bypasses the sanitized write chokepoint; `params.weight ?? 0.5` passes NaN. CLI `--weight abc` (parseFloat, src/cli/index.ts:154) and MCP save_memory (src/tools/remember.ts:95) both write `weight: .nan` to new files today |
| 2 | migrations/...cleanup.ts:94 | strip pass rewrites files with raw unsanitized frontmatter, re-serializing on-disk `.nan` verbatim |
| 3 | migrations/...cleanup.ts:72-73 | merge takes Math.max over finiteNumber fallbacks, so a member merely missing confidence contributes 1.0 and inflates the keeper, undoing feedback-lowered confidence |
| 4 | migrations/...cleanup.ts:70-71 | loser bodies dedup only against the keeper (identical losers appended twice); loser tags never unioned despite README promising metadata merge |
| 5 | src/migrate.ts:97 | scope mismatch: repairMemories walks recursively but readAllMemories/scanDir does not, so nested files get repaired yet never indexed or listed; dry-run also counts nested flat-root files the real move loop (non-recursive readdir) never touches |
| 6 | src/vault.test.ts:215 | relative-floor regression test passes even with the fix reverted (scores 14.4 vs 54.0; old buggy floor 13.5; margin 6.7%) |
| 7 | src/vault.test.ts:245 | type-boost regression test pinned by id substring ('decision-only' matches id.includes('decision')); deleting TYPE_MATCH_BOOST does not fail it |
| 8 | src/migrate.ts:105 | post-repair rebuild reads through readAllMemories' 10s TTL cache; repairMemories' raw writes never invalidate it; invalidateCache is not exported. Latent (CLI runs cold) but migrate.test.ts already calls migrate() in-process |
| 9 | src/migrate.ts:77 | move loop mutates gray-matter's content-keyed shared cache object without cloning; dry-run/real-run repair parity for confidence/last_accessed holds only via this accident; parity test compares only weight and id |
| 10 | tsconfig.json:21 | migrations/ outside tsconfig include; the destructive script has zero type-check coverage while importing 5 symbols from src/ |

Smaller notes, fix in passing: unresolved cluster members silently filtered (migrations script line 63); no try/catch around post-apply rebuildIndex (line 97); process.exit(0) after dry-run print can truncate piped stdout (line 91); stopWords Set rebuilt per search call (src/vault.ts ~553); `(ranked[0] as any)?.termScore` casts defeat type checking (src/vault.ts ~613); dead `Number.isFinite(newWeight)` guard in decayAllMemories (~753).

Line numbers as of commit 8f235aa. Re-locate by symbol if drifted.

## Commit 1: close the saveMemory sanitization hole

`fix(vault): sanitize saveMemory writes and validate numeric CLI/MCP input`

Fixes finding 1.

1. Route saveMemory's write through `writeMemoryFile` (it is in the same file). Build the frontmatter object, let sanitizeFrontmatter run inside the chokepoint. Watch the ordering: saveMemory also calls `upsertEmbedding` fire-and-forget; keep that behavior.
2. Sanitize params at the top of saveMemory regardless: `weight: finiteNumber(params.weight, 0.5)`, `confidence: finiteNumber(params.confidence, 1.0)`. Belt and suspenders is correct here; this is the public API surface.
3. CLI: in src/cli/index.ts the add command does `parseFloat(opts.weight)` with no validation. Replace with a commander argParser that rejects non-numeric and out-of-range input with a clear error instead of silently coercing:

```ts
const parseUnitFloat = (value: string): number => {
  const n = parseFloat(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new InvalidArgumentError('must be a number between 0 and 1');
  }
  return n;
};
// .option('--weight <weight>', 'Importance 0-1', parseUnitFloat, 0.5)
```

`InvalidArgumentError` comes from commander. Decision made deliberately: the CLI errors loudly, saveMemory coerces quietly as a last line of defense. A user typo should not silently become weight 0.5.
4. MCP: src/tools/remember.ts forwards `args.weight` unvalidated. Add the same finite/range check; on failure return a tool error message, do not throw.

Tests (src/vault.test.ts): saveMemory with `weight: NaN` produces a file whose raw frontmatter weight is 0.5 (read the raw file, not through the parser). Same for confidence. CLI parser: unit test parseUnitFloat directly if it is exported, otherwise cover via the saveMemory path only.

## Commit 2: migration script data safety

`fix(migrations): sanitized writes, faithful merges, visible skips`

Fixes findings 2, 3, 4 and the migration-script notes. All in migrations/2026-07-retrieval-integrity-cleanup.ts, plus one export from src/vault.ts.

1. Finding 2: export `writeMemoryFile` (or `sanitizeFrontmatter`) from src/vault.ts. Use it for BOTH apply-phase writes (strip at line 94, merge at line 95). Every write this script performs must pass through the sanitizer.
2. Finding 3: merge math must ignore absent values instead of substituting fallbacks:

```ts
const presentNumbers = (field: string) =>
  members
    .map((m) => m.parsed.data[field])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
const weights = presentNumbers('weight');
data.weight = weights.length ? Math.max(...weights) : finiteNumber(keeper.parsed.data.weight, 0.5);
```

Same shape for confidence (fallback to keeper's own value, then 1.0). access_count stays a sum over finiteNumber(v, 0) since absent means zero there; that semantic is correct.
3. Finding 4a: dedup additions against the accumulating merged content, not just the keeper:

```ts
let merged = keeper.stripped.trim();
for (const loser of losers) {
  const body = loser.stripped.trim();
  if (body && !merged.includes(body)) merged = `${merged}\n\n${body}`;
}
```

4. Finding 4b: union loser tags into the keeper: collect `member.parsed.data.tags` arrays (guard for non-arrays), dedupe case-insensitively, preserve keeper's order first. Set `data.tags` to the union. This matches the README's promise that content and metadata are merged.
5. Silent skips: when a manifest path does not resolve to a snapshot, print `skipped (missing): <relative path>`. When a cluster drops below 2 members, print `cluster skipped (fewer than 2 members present): <first path>`. An idempotent re-run and a typo must be distinguishable in the plan output.
6. Rebuild robustness: wrap the listMemories + rebuildIndex tail in try/catch. On failure print `files updated but index rebuild failed: <error>. Run the index rebuild manually before relying on semantic search.` and exit 1.
7. Dry-run exit: replace `process.exit(0)` with a plain return or process.exitCode = 0 so buffered stdout flushes. The script is top-level await ESM; restructure to a main() function if needed for early exit.
8. Update migrations/README.md if any described behavior changed (tag union, skip reporting).

Tests: the script stays outside vitest. Verify behaviorally against a THROWAWAY copy of vault-shaped fixtures in /tmp (construct 2 fake clusters, one with a missing member, one with two identical losers, one member missing confidence, one file with `.nan` weight and a Related block). Run dry-run, then --apply ON THE THROWAWAY COPY ONLY, and assert by inspection: sanitized output, correct keeper values, single appended body, unioned tags, skip lines printed. Paste the session into the eventual PR description. Never point it at the live vault.

## Commit 3: migrate scope alignment and cache correctness

`fix(migrate): align repair scope with the reader, invalidate cache, clone before mutate`

Fixes findings 5, 8, 9. Files: src/migrate.ts, src/vault.ts, src/migrate.test.ts.

1. Finding 5, decision made deliberately: repair only what the system can read. Do NOT make readAllMemories recursive (that changes runtime read semantics for every caller and would start surfacing files the vault never treated as memories). Instead constrain repairMemories to the same canonical layout scanDir reads: `global/<type>/*.md` and `projects/<project>/<type>/*.md`, non-recursive. Implement by exporting a file-enumeration helper from vault.ts that scanDir and repairMemories share, so the two can never drift again. If repairMemories encounters nothing at a nested path it previously walked, that file is simply out of scope; print nothing.
2. Finding 5, dry-run parity: the dry-run flat-file preview must enumerate exactly what the real move loop enumerates. The move loop uses non-recursive `readdir(oldDir)` with an `.md` filter; make the dry-run path use the same call. Remove the recursive walkMarkdownFiles usage from both migrate paths entirely (it remains exported for the migrations script).
3. Finding 8: export `invalidateCache` from src/vault.ts. Call it in migrate() after repairMemories returns (before the readAllMemories that feeds rebuildIndex), and after the move loop's writes. Cheap, correct regardless of process lifetime, and unblocks in-process callers like the tests.
4. Finding 9: in the move loop, clone before mutating: `parsed.data = { ...parsed.data }` immediately after `matter(raw)`, same as repairMemories already does. Parity must not depend on gray-matter's shared cache object.
5. Extend the parity test in src/migrate.test.ts to compare the FULL repair-count objects between dry-run and real run (weight, confidence, id, created, last_accessed, last_decayed, access_count), not just weight and id. Fixture must include a flat-root file missing confidence so the old accidental-aliasing path is exercised. Add a fixture with a nested file under a flat dir (e.g. `context/old/x.md`) and assert both dry-run and real run ignore it identically.

Tests: the extended parity test above, plus one asserting rebuildIndex receives post-repair ids when migrate() runs twice in the same process within 10 seconds (this pins the invalidateCache call; stub or spy rebuildIndex the same way the existing test does).

## Commit 4: make the regression tests actually regress

`test(vault): pin the relative floor and type boost for real`

Fixes findings 6 and 7. File: src/vault.test.ts.

1. Finding 6: the relative-floor test must fail when the floor is computed on the multiplied score. Two changes: write the weak memory's file with a stale `last_accessed` (e.g. 200 days ago, via direct writeFile like other fixtures, not saveMemory which stamps now) so recencyMul diverges (~1.005 vs ~2.0), and keep weight 0.1 global vs weight 1.0 project. Resulting ratio under the buggy floor: (0.6 x 1.0 x 1.005) / (1.5 x 1.5 x 2.0) is roughly 0.134, well below 0.25, so the reverted code drops the memory and the test fails. Verify the arithmetic against the constants in vault.ts before committing (weightMul = 0.5 + weight, tierBoost project 1.5, recencyMul = 1 + 1/(daysSince + 1), RELATIVE_FLOOR 0.25). Add a comment in the test stating the intended kill: 'fails if the relative floor is computed on the multiplied score'.
2. Finding 7: rename the type-test fixture so no substring of its id, title, or filename matches the query term. Fixture id something like `arch-choice-only`, type `decision`, body and tags free of the word 'decision'. Query 'decision' must return it solely via the TYPE_MATCH_BOOST branch. Sanity-check the kill: temporarily comment out the type-match branch, confirm the test fails, restore it. State in the test comment: 'fails if TYPE_MATCH_BOOST is removed'.
3. While in the file: the relative-floor code in searchMemories reads `(ranked[0] as any)?.termScore`. Remove the `as any` casts by carrying termScore in the scored element type (it is already declared there per the review; make the code use it). This is a src/vault.ts change but belongs with these tests; the casts would have masked exactly the regressions these tests pin.

## Commit 5: type-check coverage and leftovers

`chore: type-check migrations, hoist stop words, drop dead guard`

Fixes finding 10 and remaining notes.

1. Finding 10: add `tsconfig.migrations.json`:

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": { "rootDir": ".", "noEmit": true },
  "include": ["migrations/**/*", "src/**/*"]
}
```

Change the type-check script to `tsc --noEmit && tsc -p tsconfig.migrations.json`. Verify it actually flags an error by temporarily misspelling an import in the migration script, then restoring it.
2. Hoist the stopWords Set in src/vault.ts to a module-level constant next to BODY_MATCH_CAP and friends.
3. Delete the dead `Number.isFinite(newWeight)` guard in decayAllMemories (unreachable since parseMemoryFile sanitizes weight and finiteDateMs guards the timestamps; the round-2 plan marked it deletable and it survived).
4. `pnpm test` and both type-checks green.

## Final verification

1. `pnpm test`, `pnpm type-check` (now including migrations) pass.
2. `pnpm build` succeeds.
3. Front-door corruption is closed: `node dist/index.js add "tmp probe" --weight abc` exits with a clear error and writes nothing (then clean up any test memory if one was created; check with `node dist/index.js list`).
4. Migration dry-run against the live vault prints the plan INCLUDING any skip lines, and exits cleanly with full output. Do not apply.
5. `tok proxy git diff c1e92f1 HEAD --stat` for a final scope check; confirm no unrelated files changed.
6. Present to the user: per-commit summary, the throwaway-vault migration test session, and a proposed PR title and description. Do not push until approved.

## Out of scope

- Running the migration with --apply (user reviews the dry-run first).
- mergeSemanticHits minScore 0.5: reviewed and accepted; optionally promote it to a named constant if touching context.ts anyway, otherwise leave it.
- Scoring constant retuning; walker dot-directory skip rules (defensible either way; raise with the user separately if desired).
- The extract dedup test only covering the Promise.all wrapper: acceptable for now; noted for a future pass.
