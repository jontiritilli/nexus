# Decision: Autonomous memory lifecycle

Date: 2026-12-18

Parent: [N7 work plan](../plans/n7-work-plan.md) and [N7 in the tracker](../plans/local-first-enhancements.md#n7-maintain-context-autonomously).

## Decision

Extraction, MCP writes, and background maintenance change memory through one lifecycle module with one rule set, one journal, and one recovery path. Status: D1, D3, D4, and D8 settled 2026-12-18. D2, D5, D6, D7, and D9 approved 2026-12-21. Built 2026-12-21 and uncommitted pending review.

## Context

Three writers changed memory under different rules. Extraction and the MCP tools acted without review. `reflect` asked y/N, hard-deleted merged siblings, and left no rollback path. `deleteMemory` logged a bare event with no reason, evidence, or before-image, so an older transcript could restore a deleted fact. `contested` was set only by `wrong` feedback and never resolved.

## Settled decisions and rationale

| # | Decision | Rationale |
|---|---|---|
| D1 | Delete requires disproof: a higher-trust contradicting record or an explicit user retraction. Model judgment alone marks a record `contested`. Staleness archives. | A single bad extraction must not destroy a correct fact. Contesting is reversible and withholds the record from injection. This matches the earlier rule that physical deletion stays reviewable and backfills never hard delete. |
| D3 | A deleted or merged-away record keeps its before-image for 30 days (configurable), then only a hash remains. | Rollback needs the text. A bounded window keeps deleted personal content from living on disk indefinitely. The hash alone is enough to block resurrection. |
| D4 | Trust order: explicit user write, then extracted `explicit`, then `deductive`, then `inductive`. Later `valid_from`, then `observed_at`, breaks ties within a rank. Project scope overrides global inside the project and never conflicts with it. | Something the user typed outranks anything inferred. The order reuses the existing `level` field and writer. Date ties fall back to recency. |
| D8 | Autonomous merge runs everywhere in N7, including the idle-gated dream pass. `reflect` loses its y/N prompt. | N7's objective is no per-change approval. Validation, locks, journaling, and a before-image give rollback from the first run. |

D2 (tombstones), D5 (the model proposes and Nexus validates), D6 (contested lifecycle), D7 (derived corroboration), and D9 (N8 owns the CLI) follow from these. They were approved at the plan review on 2026-12-21. The [work plan](../plans/n7-work-plan.md#as-built) lists what was built and where it differs from the plan.

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| Delete on model judgment plus evidence | One bad extraction could destroy a correct fact. |
| Delete only on explicit user retraction | Leaves the Delete operation almost unused and forces contradictions to pile up. |
| No before-image, hash only | Deletes could not be rolled back. |
| 7-day before-image window | Rollback is too short if a bad delete goes unnoticed for a week. |
| Recency first, trust second | An inferred statement from yesterday could overwrite an explicit one. |
| Contest every cross-rank conflict | Leaves too many contested records for later evidence to clear. |
| Foreground writers first, background merge later | Misses the N7 objective of no per-change approval. |
| Exact and near-exact duplicate merges only | Complementary-claim merges would stay proposal-only. |

## Consequences

- Deletes carry a reason and evidence, write a tombstone, and keep a 30-day before-image outside the scanned vault.
- Contested records are withheld from automatic injection until evidence resolves them.
- `reflect` runs without a prompt. Use `--dry-run` to preview.
- The first autonomous pass never deletes and is rehearsed on a copy of the vault. Existing files need no rewrite.
- Injection eligibility, policy, and the selector do not change. N8 owns the preview, history, and rollback commands.
- A delete writes a tombstone (claim hash and scope) so an older transcript cannot restore the claim. A direct user write, or an explicit write observed after the delete, clears it. A merge keeps no tombstone, because the claim lives on in the merged record.
- Reflect no longer deletes on the model's say-so. Its removal proposals become `contested` records with a reason. Genuine conflicts between records go through `resolveConflict`.
- The first dream pass over a vault is conservative: merges and content rewrites are held (counted and logged, not written) and nothing existing is removed.
- A reflect conflict with no winner is flagged, not contested: both records stay active and a `flag` entry is journaled. This amends the D6 wording for that case. Supersessions that tie still contest both records.
- `delete_memory` takes an optional `reason`. It counts as the user's own retraction, so it deletes.
- Corroboration is derived from provenance. A repeat statement from another session records a `restated` event.
- Every vault mutation rewrites a small stamp under `_provenance/` so other processes drop a stale read cache.

## Open question

An MCP write with `level: deductive` ranks as a user write, because D4 treats any MCP or CLI write as the user's own. Harness scenario 06 (trust order) still fails for this reason. Whether MCP writes should rank by their declared `level` is not decided. D4 stands as written.
