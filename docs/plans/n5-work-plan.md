# N5 work plan: resend corrected facts once

Status 2026-12-17: landed. Committed and pushed to main. `pnpm harness:n5` passes all ten scenarios against the rebuilt CLI. Decisions settled with the user. Parent: [N5 in the local-first tracker](local-first-enhancements.md#n5-detect-edits-within-a-session).

## What the code did before N5

| Area | Behavior before N5 |
|---|---|
| Session file | `~/.nexus/sessions/<session id>.json` stores only `memoryIds`. |
| CLI filter | The context command removes any stored id from the candidate set before selection. |
| Revision | N3 already records a `revision` per offered memory in the selection log (`revisionOf` in `src/context-selector.ts`). Session state does not keep it. |

Consequences:

1. **Corrections are suppressed.** An in-place edit keeps its ID, so the corrected text is never resent in that session.
2. **Summary-only delivery suppresses the full body.** A memory delivered as a summary is filtered out later, so the omitted detail never arrives.
3. **Concurrent hooks can lose ids.** Two hooks read the file, add their ids, and write back. The last write wins.

## Decisions (settled 2026-12-17)

Rationale lives in the [decision record](../decisions/n5-session-delivery.md).

| # | Decision |
|---|---|
| D1 | Summary-delivered memories are re-offered every turn and upgraded when the selection renders them in full. Upgrade happens once per id. A delivered full is never downgraded. |
| D2 | Legacy ID-only state files: every legacy id gets one refresh, bounded by the same token budget as any other injection. No separate cap. |
| D3 | Per-session lock files with merge on save: union of ids, full beats summary for the same revision (a newer revision replaces the stored entry), stale-lock recovery. State never ends up corrupt or loses deliveries. |
| D4 | Marking text: ` (updated; replaces earlier text)` for corrections and ` (full text; replaces earlier summary)` for upgrades. |
| D5 | Digest reuses `revisionOf` (type, summary, content). Access counters, timestamps and decay do not trigger a resend. Delivered form and revision are recorded only for items actually included in the block. Budget-omitted items stay eligible. |

## Work packages

Run in separate worktrees, then one advisor merges, runs the full suite, and reviews scope. No commits before your review.

### WP-A: state module

- Session state records, per id, the delivered form (`full` or `summary`) and the delivered revision.
- Read legacy ID-only files. A legacy id has an unknown revision and is eligible for one refresh (D2).
- Per-session lock file in the session directory. Save merges with the on-disk state: union of ids, full beats summary for the same revision, a newer revision replaces the stored entry. Recover a stale lock (D3).
- Keep the 14-day cleanup and reset behavior.

**Done when:** unit tests cover legacy read, merge, concurrent saves, stale-lock recovery and corrupt-file handling.

### WP-B: CLI and selector wiring

- Replace the stored-id filter with a per-item decision: skip if the delivered revision matches and the delivered form is at least as full as the selected form. Otherwise offer.
- Re-offer summary-delivered ids every turn so the selector can upgrade them (D1).
- Mark replacements with the D4 text. Never downgrade.
- Record form and revision only for items in the final block (D5). Budget-omitted items stay eligible.
- Preserve card hashing and `--no-dedupe`. Recheck visibility on every selection. `inspect-injection` stays read-only.

**Done when:** a correction is delivered once, a summary upgrades once, and a repeated query adds nothing.

### WP-E: harness (baseline first)

- Capture the baseline against current `main` before any package merges.
- Scenarios: record, update employer, repeat twice. Summary then detail request. Summary-only edit, metadata-only touch, budget omission, policy restriction, session reset, legacy state file, concurrent hooks.
- Drive the built CLI in a throwaway `HOME`. No network. Follow the layout in `scripts/n4-harness`.

### WP-D: documentation

- This plan, the [decision record](../decisions/n5-session-delivery.md), the tracker row and section, and the user docs in [memory management](../memory-management.md#once-per-session) and [CLI](../cli.md#context-injection).
- No em dashes. Check internal links.

### Advisor

Merges WP-A first, then B, runs lint, type-check, the full suite and the harnesses, reviews scope, applies fixes and returns a brief. Commits are atomic, one per package, proposed by the advisor.

## Acceptance

- Deliver a record, update its employer, repeat the query twice. The correction is delivered exactly once, with the D4 marker.
- Deliver a summary, then request detail the summary lacks. The full text arrives once, with the D4 marker, and never downgrades.
- A summary-only edit resends. A metadata-only touch does not.
- A budget-omitted item stays eligible on the next turn.
- A policy restriction withholds the item even if it was delivered before.
- A session reset clears state.
- An old ID-only state file refreshes each id once within the normal budget.
- Concurrent hooks keep every delivered id and leave a valid file.

## Out of scope

N7 autonomous removal rules, loosening the selector candidate cutoffs, and any change to injection eligibility or policy.
