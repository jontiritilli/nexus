# N7 work plan: maintain context autonomously

Status 2026-12-21: built in the `n7-integration` worktree, uncommitted pending review. All nine decisions are settled: D1, D3, D4, and D8 on 2026-12-18, D2, D5, D6, D7, and D9 approved 2026-12-21. `pnpm harness:n7` drives the built CLI and MCP server. Scenario 06 (trust order) still fails, see [open question](#open-question). Parent: [N7 in the local-first tracker](local-first-enhancements.md#n7-maintain-context-autonomously). N4 and N5 have landed, so N7 is unblocked. Part 2 (incremental reflect, [WP-G](#part-2-incremental-reflect-wp-g)) was added 2026-12-18 and is built in the same worktree (uncommitted), see its status under WP-G.

## Scope in one paragraph

Today three writers change memory with three different rule sets: transcript extraction, MCP tools, and `reflect`. Extraction and the MCP tools act without review, but `reflect` asks y/N and hard-deletes without a rollback path. Nothing stops an older transcript from restoring a fact we deleted. N7 puts all three behind one lifecycle module with one rule set, one journal, and one recovery path. It adds the three things that are missing: **tombstones**, **conflict resolution**, and **autonomous merge and retract**. It adds no new CLI surface and does not touch retrieval.

## What the code does today

| Operation | Where it lives | Gap against N7 |
|---|---|---|
| Create | `saveMemory`, extraction `create` with deterministic IDs | Works. `save_memory` refuses near-duplicates unless `allow_duplicate` is set. |
| Deduplicate | `findNearDuplicates`, audit `exact-duplicate` and `semantic-duplicate` | The audit actions require review. Corroboration is not counted. |
| Update | `updateMemory`, extraction `update` | Works at record level. No claim-level edit inside a compound record. |
| Merge | `reflect.applyConsolidationPlan` | Needs an interactive y/N. Hard-deletes siblings. No snapshot. Not in the audit engine. |
| Supersede | `supersedeMemory` (locked, journaled), extraction `supersede`, audit `prose-supersession` | Works. Audit side requires review. |
| Delete | `deleteMemory` unlinks the file and logs a bare `deleted` event | No reason, no evidence, no before-image, no tombstone. Extraction has no delete action. |
| Contested | Set only by `applyFeedback('wrong')` | No reason recorded, no conflict detection, no re-evaluation, no resolution path. |
| Priority | `applyFeedback` helpful, wrong, stale; decay; `last_validated` | Exists. N7 only adds tests and the corroboration input. |
| Recovery | Audit engine has snapshots and rollback | Extraction, MCP, and reflect writes have none. |

## Decisions

Settled with the user on 2026-12-18: D1, D3, D4, D8. Approved at the plan review on 2026-12-21: D2, D5, D6, D7, D9. Rationale is in the [decision record](../decisions/n7-lifecycle.md).

| # | Status | Decision |
|---|---|---|
| D1 | Settled | **Delete requires disproof.** Lack of support never deletes. Staleness archives (existing path). A delete needs a higher-trust contradicting record or an explicit retraction from the user. A record the model only believes is wrong becomes `contested`: withheld from injection and reversible. |
| D2 | Approved 2026-12-21 | **Delete writes a tombstone.** The tombstone holds the claim hash, scope, reason, evidence refs, and time. Create and update check it, so an older transcript cannot restore the claim. A newer explicit user statement clears the tombstone. |
| D3 | Settled | **Before-image retention.** A deleted or merged-away record keeps its full before-image under `_provenance/removed/` for rollback, outside the scanned vault. After 30 days (configurable) only the tombstone hash remains. |
| D4 | Settled | **Trust order for conflicts.** Explicit user write (MCP or CLI) over extracted `explicit`, over `deductive`, over `inductive`. Within one rank the later `valid_from`, then `observed_at`, wins. A project-scope record never conflicts with a global one. It overrides it inside that project. |
| D5 | Approved 2026-12-21 | **The model proposes, Nexus validates.** The model returns a relation (same claim, update, conflict, unrelated) and cites IDs and evidence. Nexus checks that IDs exist, scopes match, evidence is cited, and the precedence rule allows the action. An invented ID or a failed check drops the action. This is already the pattern in `reflect.validatePlan` and extraction. |
| D6 | Approved 2026-12-21 | **Genuine conflicts become `contested`.** When D4 cannot pick a winner in a supersession, both records get `status: contested` and a recorded reason. A reflect conflict with no winner is flagged instead (D16 in the [first-pass follow-ups](n7-first-pass-followups.md)): both records stay active. Contested records are withheld from automatic injection and from default search. A newer record on the same subject or a feedback event triggers re-evaluation. |
| D7 | Approved 2026-12-21 | **Corroboration is derived, not stored.** Count distinct `session_id` or harness values across provenance events for a record. No new frontmatter field. A second independent source raises confidence by a fixed step. Retrieval and repeat injection never count. |
| D8 | Settled | **Merge runs everywhere in N7, including the dream pass.** The dream pass uses the existing idle and threshold gate. The y/N prompt in `reflect` goes away. `reflect --dry-run` stays as the preview. Every merge is validated, locked, journaled, and rollbackable. |
| D9 | Approved 2026-12-21 | **Scope boundary with N8.** N7 ships library functions and a harness. N8 owns the user-facing commands for preview, history, and rollback. |

## Design

One module, `src/lifecycle.ts`. Callers pass typed operations. The module owns the rules.

```
caller (extract | MCP tool | dream/reflect)
  -> propose ops: create | update | merge | supersede | retract | contest
  -> validate (D5): ids, scope, evidence, precedence (D4), tombstones (D2)
  -> lock affected memories, recheck revisions
  -> before-image for merge and delete (D3)
  -> apply through existing vault functions
  -> journal: op id, action, reason, evidence, before and after revisions
  -> reconcile: embeddings, derived_from links, session state
```

Rules that apply to every op:

- **Idempotent.** An op has a stable id from its inputs. A retry finds the journal entry and returns without writing.
- **Revision recheck under lock.** If a record changed since the proposal, the op is dropped and re-proposed on the next pass.
- **Merge keeps the strictest policy.** The merged record takes the stricter `injection_policy` and the higher `sensitivity`. Evidence refs and citations are unioned. Merge never crosses type, tier, or project scope.
- **Retract.** A new extraction action. With no replacement text it deletes (D1 and D2 apply). With replacement text it rewrites only the affected claim in place and keeps the ID.
- **Supersede keeps its predecessor.** Only a disproven claim is retracted.

## Work packages

Run in separate worktrees, then one advisor merges, runs the full suite and the harnesses, and reviews scope. No commits before your review. Wave 1 runs in parallel. Wave 2 starts after Wave 1 merges.

### Wave 1

**WP-A: tombstones, journal, before-images.**
New `src/tombstones.ts` and the journal additions to `src/provenance.ts`. `deleteMemory` takes a reason and evidence and writes the tombstone and before-image under the existing lock. Library function `rollbackLifecycleOp(opId)` restores a before-image. Purge job for D3 retention.
**Done when:** unit tests cover delete, tombstone match, tombstone clear on explicit restate, rollback, retention purge, interrupted delete, and replay after deletion.

**WP-B: conflict resolution.**
Pure function `resolveConflict(a, b)` in `src/conflict.ts` implementing D4 and D6. Add a recorded `contested_reason`. Verify that contested records are withheld from automatic injection and default search, and fix that if they are not. Re-evaluation hook for new evidence.
**Done when:** table-driven tests cover each precedence step, same-rank ties, project override, conflicting dates versus conflicting facts, and re-evaluation after new evidence.

**WP-D: corroboration and priority.**
Derive corroboration counts from provenance (D7). Wire the confidence step. Add ranking tests before and after helpful, wrong, and stale feedback. No new ranking mechanism.
**Done when:** a fact seen by two independent sessions outranks the same fact from one. Repeat injection changes nothing. Ranking moves as expected after each feedback outcome.

### Wave 2

**WP-C: lifecycle module and caller wiring.**
`src/lifecycle.ts` as designed above. Route extraction (`create`, `update`, `supersede`, new `retract`), the MCP write tools, and reflect through it. Remove the y/N prompt from `reflect`. Make reflect merges and conflict proposals run in the dream pass (D8). Keep `reflect --dry-run`.
**Done when:** each caller produces journal entries through the one module. A merge is rollbackable. A stale proposal is dropped. Old tests still pass.

### Verification and docs

**WP-E: harness `pnpm harness:n7`.**
Capture the baseline against current `main` before any package merges. Follow the layout in `scripts/n5-harness`. Drive the built CLI and MCP in a throwaway `HOME` with a synthetic vault, deterministic embeddings, and a stubbed model. No network.

**WP-F: documentation (done).**
This plan, `docs/decisions/n7-lifecycle.md`, the tracker row and section, [memory management](../memory-management.md), [dreaming](../dreaming.md), and [MCP tools](../mcp-tools.md) where delete behavior changes. No em dashes. Check internal links.

### Advisor

Merges Wave 1 in the order A, B, D, then Wave 2, runs lint, type-check, the full suite, and all harnesses, reviews scope, applies fixes, and returns a brief. Commits are atomic, one per package, proposed by the advisor.

## As built

Everything below is implemented and uncommitted. The module is `src/lifecycle.ts`. Supporting files: `src/tombstones.ts`, `src/removal.ts`, `src/conflict.ts`, `src/corroboration.ts`, `src/revision.ts`, `src/scope-override.ts`. The journal is `_provenance/lifecycle.jsonl`. Tombstones and before-images live under `_provenance/` too.

Deviations and decisions made while building:

- **Restated provenance event.** D7 counts distinct sessions across provenance events. A repeat statement of an existing fact created no event, so extraction now emits a `restated` event when a create exactly restates a candidate. It counts toward corroboration. Retrieval, reinforcement, feedback, and deletes never count. Each extra source adds 0.1 confidence, capped at two extra sources.
- **Conservative first dream pass.** The first dream pass that completes reflect over a vault holds merges and content rewrites. Held merges and held rewrites are counted and logged, with nothing written for either (D15). A conflict that has a winner is flagged in this pass, not superseded or contested: both records stay active (decided after the second rehearsal, which withheld 22 records otherwise). It never removes anything. Later passes merge, rewrite, and resolve. A run where reflect did not finish does not end conservative mode.
- **Reflect deletions become contests.** The model's `deletions` list no longer deletes. Each entry becomes a `contest` op with the reason recorded (D1). The prompt now says so.
- **Reflect proposes conflicts.** The plan gained a `conflicts` list of pairs. Nexus decides the winner with `resolveConflict`. A winner supersedes the loser. No winner flags the pair (D16): both records stay active and a `flag` entry is journaled. The op id is a hash of the sorted pair and the verdict reason, so a repeat pass adds nothing. The model's own wording of the conflict goes in the journal reason but not in the hash.
- **Project override as a post-filter.** `gatherCandidates` filters out a global memory when a project memory in the same project has the same type and title. The filtered entry reports `overridden by project memory`. Neither record changes status. Records without a title are never overridden.
- **Mutation-stamp cache invalidation.** A second process could read a stale in-memory cache after another process changed the vault (second-client scenario). Every vault mutation now rewrites `_provenance/mutation-stamp`. A cache read compares it with the stamp it holds and reloads on a mismatch. The TTL still bounds staleness if the stamp cannot be written.
- **Claim rewrite gated like a delete.** A `retract` with replacement `content` removes one claim in place and keeps the ID. It needs the same disproof as a delete: an explicit user retraction or a higher-trust `contradicted_by` record. Without disproof the record becomes `contested` and the text is untouched. Extraction marks a retraction as the user's own only when a cited turn is a user turn.
- **Merge removal keeps no tombstone.** Merging deletes the siblings with a before-image but no tombstone, because the claim lives on in the merged record. Rolling back a merge restores the siblings and the primary.
- **`delete_memory` gained optional `reason`.** The MCP delete runs a `retract` op as a user statement, so it deletes. With no reason it records `deleted by the user through delete_memory`.
- **Tombstone clearing.** A direct user write (`source` manual or absent) clears a matching tombstone. So does an `explicit` write observed after the tombstone time. Anything else raises a tombstone error and the write is dropped.
- **Dream start-up.** Each dream run first recovers interrupted deletes and purges expired before-images (30 days by default, `lifecycle.removedRetentionDays` in config). It then runs reflect with actor `dream`.
- **`contested_reason`.** A new optional frontmatter field, kept only while the status is `contested`, capped at 500 characters. `wrong` feedback records `feedback: reported wrong`.

- **First-pass follow-ups (D15 to D17).** Content rewrites are held on the conservative pass and counted as `heldUpdates` in the reflect result, the run record, and the `nexus dream` line. A held rewrite counts as reviewed under Part 2 state. A conflict with no winner becomes a `flag` lifecycle op (journal action `flag`), listed in the run record as `lifecycle.conflicts`. A single-record removal proposal is still contested. Harness scenario 04 now drives `applyConsolidationPlan` and expects both records active, one flag entry, and no second entry on a repeat. See [first-pass follow-ups](n7-first-pass-followups.md).

### Open question

Trust-order scenario 06 still fails in the harness. Under D4, an MCP write with `level: deductive` ranks as a user write, because any write through the `mcp` or `cli` channel counts as the user's own, whatever `level` it declares. The scenario expects such a write to rank as `deductive`. Whether MCP writes should rank by their declared `level` is not decided. This is recorded as a question, not a decision. D4 stands as written until it is ruled on.

## Part 2: incremental reflect (WP-G)

Added 2026-12-18 after the first rehearsal. Part 1 made reflect run in every dream pass. Each pass reviews the whole vault, so the cost does not fall after the first pass. On a copy of the real vault, one pass covered 411 memories in about 85 model batches, roughly 245k input tokens and about 10 minutes. At the observed rate of about 2.7 passes a week that is roughly $2 a week at Sonnet 5.5 list prices. Dreaming runs in the background, so cost matters more than time. Part 2 makes the first pass the intensive one and later passes light.

### Decisions

Settled with the user on 2026-12-18.

| # | Decision |
|---|---|
| D10 | **Review only what changed.** Reflect keeps the last reviewed revision of each memory in `_provenance/reflect-state.json`. A pass sends memories that are new or whose revision differs. The file is derived: deleting it causes one full pass. |
| D11 | **Neighbors by embedding.** Each changed memory travels with its 3 nearest unchanged memories in the same scope and type, found with the local embeddings, so merges and conflicts still have something to compare against. With no embeddings, fall back to the whole batch. |
| D12 | **Periodic full rescan.** A full pass runs when the last one is over 30 days old (`dream.fullRescanDays`, default 30, 0 means never). `nexus reflect` run by hand is always a full pass. |
| D13 | **Record only what was answered.** Revisions are saved only for batches that got a usable answer. A failed batch is retried on the next pass. |
| D14 | **Measure the cost.** Each dream run records the input and output tokens that reflect used, so the real cost is visible. |

### Work package

**WP-G: incremental reflect.**
New `src/reflect-state.ts`. Changes to `src/reflect.ts` (dirty selection, neighbor selection, state recording, token totals) and `src/dream.ts` (full rescan gate, usage in the run record). A harness scenario shows that a second pass sends only the changed memories. Update [dreaming](../dreaming.md).
**Status 2026-12-18: built, uncommitted.** `src/reflect-state.ts`, incremental selection in `src/reflect.ts`, the rescan gate and token totals in `src/dream.ts`, and harness scenario 15 (new, not in the baseline).
**Done when:** unit tests cover dirty detection, neighbor selection, the embedding fallback, failed-batch retry, the 30-day rescan, and token totals. A second pass on an unchanged vault makes no model calls. Part 1 tests still pass.

### Out of scope for Part 2

- A different model or prompt for reflect.
- Changing the first-pass behavior (conservative merges, contests) from Part 1.

## Acceptance (harness scenarios)

1. **Create and dedupe.** A second source stating the same fact reuses the record and counts once per source.
2. **Correct in place.** Change the employer. The title, ID, and unrelated details survive.
3. **Supersede by date.** A newer job title supersedes the old one. The old one stays as history. A current query returns the new one.
4. **Dates versus facts.** Two records with different `valid_from` resolve by date. Two same-rank records with the same date and different values are flagged: both stay active and one `flag` entry is journaled.
5. **Project override.** A project preference beats a global one inside that project and does not conflict outside it.
6. **Trust order.** An explicit user write beats an inferred extraction for the same subject.
7. **Retract whole.** A record disproven by a higher-trust record or an explicit user retraction is deleted, tombstoned, and removed from the index. A record the model alone calls wrong becomes `contested` and is not deleted (D1).
8. **Retract one claim.** A compound record loses only the bad claim.
9. **No resurrection.** Replay the original transcript after a delete. The claim does not return. A later explicit restatement clears the tombstone and does return it.
10. **Contested lifecycle.** A contested record is withheld from injection, then resolves when new evidence arrives.
11. **Merge.** Complementary records merge, keep the strictest policy, union evidence, and roll back cleanly.
12. **Priority.** Ranking changes as expected before and after feedback.
13. **Failure modes.** Concurrent edits, a missing vector, an interrupted merge, and rollback leave the vault consistent. Retries do not duplicate.
14. **Second client.** A second client session sees the same current facts and none of the removed ones.

## Backfill for existing memories

Required by the standing rule that every enhancement keeps and upgrades the memories already in the vault.

- **No rewrite of existing files.** A vault with no tombstones, no `contested_reason`, and no lifecycle journal is valid. A missing field means legacy, not invalid.
- **Nothing is deleted or demoted at rollout.** The first autonomous pass never deletes. Existing contradictions surface as `contested` with a reason, not as deletions. Backfills never hard delete.
- **Old transcripts.** Extraction cursors already in place are not replayed. Tombstones apply only to deletes made after N7 ships.
- **Rehearse first.** Run the first dream pass with the lifecycle module against a copy of the real vault (`audit run --rehearse` style) and review the journal before enabling it live.
- **Legacy `deleted` events.** Old bare `deleted` events in `events.jsonl` stay as they are. They create no tombstones, because the claim text is gone.

## Out of scope

- Any CLI command for preview, history, or rollback (N8).
- Provider abstraction and Copilot (N9).
- Selector, injection eligibility, cutoffs, and policy changes.
- Reference inventories (N6).
- Review-gated audit actions for historical cleanup. They stay as they are.
- A plugin framework, remote storage, or multi-user permissions.
