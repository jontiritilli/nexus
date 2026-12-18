# N7 follow-up: make the first dream pass safe

Status 2026-12-18: D15, D16, D17 and WP-H1 to H3 are built and uncommitted in the `n7-integration` worktree. The rehearsal on a fresh copy of the real vault is the next step and has not run. D18 is not built. Decision after the second rehearsal: on the conservative pass a conflict with a winner is also flagged, not contested. Parent: [N7 work plan](n7-work-plan.md). Part 1 and [Part 2](n7-work-plan.md#part-2-incremental-reflect-wp-g) are built and uncommitted in the `n7-integration` worktree.

## Why

A rehearsal of the first dream pass ran on a copy of the real vault (550 memories). It removed nothing, but it did more than a conservative first pass should:

- It rewrote the text of 69 memories. The first pass held merges but not rewrites.
- It contested 31 memories. About 20 of those came from 10 conflict pairs where `resolveConflict` found no winner, so both sides were withheld from injection. That hid a real user preference (`pref-concise-responses`) and genuine open disagreements the user wants to see.

A dry run on a fresh copy showed the same shape: 25 merge proposals, 73 rewrites, 8 removal proposals, and 10 conflicts.

## Decisions

| # | Status | Decision |
|---|---|---|
| D15 | Built | **Hold content rewrites on the conservative first pass.** Proposed `updates` are counted and logged, not written, the same way merges are held today. Later passes apply them. |
| D16 | Built | **A conflict with no winner flags, it does not contest.** When `resolveConflict` returns `contested`, both records stay `active`. The pair is written to the lifecycle journal as a `flag` entry and listed in the dream run summary. No new frontmatter field. |
| D17 | Built | **Single-record model doubt is unchanged.** A reflect removal proposal still becomes `contested` with a reason. D1 stands. |
| D18 | Open | **Scenario 06 (trust order).** Either the harness creates the inferred record through extraction, or `trustRank` ranks an MCP write that declares `level: deductive` or `inductive` by that level. Not decided. This plan does not change `trustRank`. |

D16 changes the D6 wording in the N7 plan ("Genuine conflicts become `contested`"). A flagged pair stays active until new evidence or a user decision resolves it.

## Work

**WP-H1: hold rewrites.** In `src/reflect.ts`, when `conservative` is set, count `updates` into a new `heldUpdates` field on `ReflectResult` and skip applying them. Carry `heldUpdates` into the dream run record and the `nexus dream` log line beside the held-merge count. Part 2 state: a held rewrite counts as reviewed, so it is not proposed again until the memory changes or the 30-day rescan runs. Say this in the log line.

**WP-H2: flag conflicts.** In `src/lifecycle.ts` and `src/reflect.ts`, route a `contested` result from `resolveConflict` to a new `flag` journal action. The op id is a hash of the sorted pair and the reason, so a repeat pass does not write a second entry. Add a `conflicts` list (ids, reason) to the dream run lifecycle summary. Winner cases (trust, `valid_from`, `observed_at`, project override) are unchanged.

**WP-H3: harness and docs.** Update the harness scenario 04 check for the same-rank, same-date case: it now expects both records active and a `flag` entry. Report the change. Do not re-capture `baseline.json`. Update [dreaming](../dreaming.md), [memory management](../memory-management.md), and the As built section of the [N7 work plan](n7-work-plan.md).

## Done when

- A conservative pass writes no content rewrites and reports the held count.
- The second pass writes them, and an unchanged vault produces no further proposals (Part 2).
- Two conflicting records with no winner both stay `active`, one `flag` entry exists, and the pair appears in `nexus dream log`.
- A repeat pass adds no second `flag` entry.
- All existing tests pass. The harness shows no regression except the scenario 04 expectation, which is called out.
- A new rehearsal on a fresh copy of the real vault shows zero rewrites written, zero conflict pairs withheld, and a review list the user can read.

## Rehearsal

Run it as in the first rehearsal: copy the vault, point the CLI at the copy with `NEXUS_VAULT_PATH`, keep the real HOME so credentials work, and force `nexus dream`. Check that the copy and the original differ only by the expected audit changes. Do not run it against the live vault.

## Out of scope

- Scenario 06 (D18) until it is decided.
- Changing which memories reflect proposes for removal.
- Any CLI command to review or clear flags (N8).
