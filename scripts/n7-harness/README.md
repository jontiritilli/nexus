# N7 functional harness

Checks "maintain context autonomously" (see `docs/plans/n7-work-plan.md`, section "Acceptance
(harness scenarios)"). It drives the built CLI (`dist/index.js`) and MCP server (`--mcp`) as real
processes. Every scenario gets a throwaway `HOME`, its own vault, and its own session dir. Embeddings
come from a deterministic stand-in for `@xenova/transformers` (`stub-transformers.mjs`, loaded through
`register.mjs` and `hooks.mjs`). The model is a stub: a loopback HTTP server in this process that
answers the Anthropic Messages API with whatever JSON the scenario scripts, reached through
`ANTHROPIC_BASE_URL`. No network beyond 127.0.0.1, no model downloads, no real credentials.

## Run

```
pnpm build
pnpm harness:n7                                    # same as: node scripts/n7-harness/run.mjs
node scripts/n7-harness/run.mjs --only 07-         # scenarios whose name contains the text
node scripts/n7-harness/run.mjs --out report.json # default: $TMPDIR/nexus-n7-report.json
node scripts/n7-harness/run.mjs --no-fail          # always exit 0
node scripts/n7-harness/run.mjs --strict           # exit 1 on anything that is not a pass
node scripts/n7-harness/baseline.mjs               # rewrite baseline.json (never fails)
```

`baseline.json` was captured on current `main` (revision in its `meta`), before any N7 package.
Do not re-capture it after N7 merges. Compare against it.

## Reading the output

Each scenario is classified against its baseline entry:

| Label | Meaning | Exit code |
|---|---|---|
| `PASS` | Passes now, passed in the baseline | 0 |
| `PROGRESS` | Passes now, failed or was pending in the baseline | 0 |
| `BASELINE-FAIL` | Fails now and failed in the baseline (N7 behavior still absent) | 0 |
| `PENDING` | Needs an N7 library function that is still absent, as in the baseline | 0 |
| `REGRESSION` | Passed in the baseline, fails or goes pending now | 1 |
| `NEW-FAIL` | Was pending in the baseline, now runs and fails (the N7 function landed but is wrong) | 1 |

Scenario status is `pass` (every concrete check holds), `fail` (a concrete check failed), or
`pending` (no concrete check could run). A step that needs an N7 surface that is absent is recorded
as a pending check: it never fails the scenario, and the scenario line shows the count. When the
surface appears, the step runs as a hard check, so a partially pending scenario that passes today
can regress later. Pending detection probes `dist` (export lists read in a child process, plus a
text scan), so the same harness works before and after the packages merge:

| Surface | Probe |
|---|---|
| `resolveConflict(a, b)` | exported from `dist/conflict.js` |
| `rollbackLifecycleOp(opId)` | exported from `dist/tombstones.js`, `lifecycle.js` or `provenance.js` |
| corroboration | any built source mentions `corroborat` |
| lifecycle module | `dist/lifecycle.js` exists |

Library calls run in a child process under the scenario's `HOME`, never in the harness process.

## Scenarios

| # | Name | Asserts | Pre-N7 |
|---|---|---|---|
| 1 | create-dedupe | A second source reuses the record (extraction) and `save_memory` refuses a near-duplicate. Corroboration counts each independent source once (pending) | pass, 2 pending |
| 2 | correct-in-place | Employer changed by an `update`: id, title and unrelated details survive, no extra record, update journaled | pass |
| 3 | supersede-by-date | A newer title supersedes the old one, which stays as history; a current query returns only the new one | pass |
| 4 | dates-versus-facts | `resolveConflict`: later `valid_from` wins in either argument order; same rank, same date, different values is contested | pending |
| 5 | project-override | Inside the project the project preference is injected and the global one is not; outside, the reverse; neither is contested | fail |
| 6 | trust-order | An explicit write is not superseded by an extracted `deductive` replacement; `resolveConflict` ranks explicit first (pending) | fail |
| 7 | retract-whole | `retract`: explicit user retraction deletes and removes from search and the vector index; model-only doubt becomes `contested`, not deleted; a higher-trust record disproves an extracted one | fail |
| 8 | retract-one-claim | A compound record loses only the bad claim, keeps id, title, status | fail |
| 9 | no-resurrection | After `delete_memory`, a replayed copy of the transcript does not restore the claim; a later explicit `add` does | fail |
| 10 | contested-lifecycle | `wrong` feedback contests; contested is withheld from `context` and `search_memories`; new evidence resolves it to active | fail |
| 11 | merge | `reflect --dry-run` previews only; `reflect` with no stdin merges without a prompt; strictest sensitivity and policy, unioned evidence; rollback restores both (pending) | fail |
| 12 | priority | Ranking before and after `helpful`, `wrong` and `stale` feedback | pass |
| 13 | failure-modes | Six concurrent feedback calls lose no update; missing vector index degrades and rebuilds; retry after lost cursor does not duplicate; a killed run changes nothing; no stray lock or temp files. Interrupted mid-apply merge and rollback of a delete are pending | pass, 2 pending |
| 14 | second-client | Two MCP clients plus the CLI see the same current facts. Checked right after the change and again after the read cache expires | fail |

## Assumed shapes (adjust when the N7 packages land)

The plan does not fix these. They are isolated so a mismatch is a one-line change:

- The extraction `retract` action is sent as `{ action: 'retract', id, reason, evidence_refs, claim?, content?, contradicted_by? }`.
  `content` is the replacement text for a one-claim retraction. `contradicted_by` names the
  higher-trust record. Explicit user retraction versus model-only doubt is told apart by the cited turn
  (a user turn saying "forget", versus an assistant-only turn). See scenarios 7 and 8.
- `resolveConflict(a, b)` takes two Memory objects. The result is read tolerantly (`interpretResolution` in
  `lib.mjs`): a winner as `winner`, `winnerId` or `keep`, and contested as `contested: true` or an
  `action`, `outcome`, `resolution`, `status` of `contested`.
- `rollbackLifecycleOp(opId)` takes the op id from the journal: the last event in `events.jsonl` carrying
  `op_id`, `opId` or `operation_id`.
- Corroboration is read from provenance events: distinct `session_id` values for a record (D7).

## Fixtures

`fixtures.mjs` holds the synthetic facts and a transcript helper; seeds are written through the CLI
(`add`), which is an explicit user write. Change fixtures only together with a new baseline (the
fixture hash is printed, and a mismatch warns).
