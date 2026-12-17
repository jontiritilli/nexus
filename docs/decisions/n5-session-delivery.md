# Decision: Session delivery by revision and form

Date: 2026-12-17

Parent: [N5 work plan](../plans/n5-work-plan.md) and [N5 in the tracker](../plans/local-first-enhancements.md#n5-detect-edits-within-a-session).

## Decision

Session state records the delivered form and revision for each memory, not only its id. A memory is resent once when its revision changes and once when a summary upgrades to full text. Status: intended behavior, in review pending validation.

## Context

Session state stored only ids, and the CLI filtered those ids out. A corrected memory kept its id and was suppressed. A memory delivered as a summary hid its full body for the rest of the session. Two concurrent hooks could overwrite each other's ids.

## Decisions and rationale

| # | Decision | Rationale |
|---|---|---|
| D1 | Summary-delivered memories are re-offered every turn and upgraded when the selection renders them in full. Upgrade happens once per id. A delivered full is never downgraded. | The selector already decides full or summary per query. Re-offering lets a later query that needs detail get it. One upgrade and no downgrade bound the cost. Local-only mode with no selector is an edge case, and the proposal stands there. |
| D2 | Every legacy id in an ID-only state file gets one refresh, bounded by the same token budget as any other injection. No separate cap. | Legacy state has no revision, so a change cannot be ruled out. One refresh is safe, and the normal budget already limits the cost. A second cap would add a setting for a one-time event. |
| D3 | Per-session lock files with merge on save: union of ids, full beats summary for the same revision (a newer revision replaces the stored entry), stale-lock recovery. | Hooks can run at the same time. A lock plus merge keeps every delivery and never leaves a corrupt file. Stale-lock recovery keeps a crashed hook from blocking the session. |
| D4 | Mark replacements with ` (updated; replaces earlier text)` for corrections and ` (full text; replaces earlier summary)` for upgrades. | Earlier text stays in the conversation. The model needs to know which text wins. |
| D5 | Reuse `revisionOf` (type, summary, content) as the digest. Access counters, timestamps and decay do not trigger a resend. Record form and revision only for items actually included in the block. Budget-omitted items stay eligible. | One digest means selection logs and session state agree. Volatile fields would resend unchanged facts. Recording only delivered items means an omitted item is never treated as delivered. |

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| Resend every turn | Reverses the once-per-session saving. |
| Cap legacy refreshes separately | Adds a setting for a one-time event. The normal budget already bounds it. |
| Last write wins on save | Loses ids under concurrent hooks. |
| Hash all fields, including counters | Every access would trigger a resend. |
| Allow full to downgrade to summary | Replaces better text with worse text. |

## Consequences

- Earlier text remains in the conversation. A replacement carries a marker so the model can tell which text applies.
- Session directories hold lock files next to state files.
- Injection eligibility and policy do not change.
- See [memory management](../memory-management.md#once-per-session) and [CLI](../cli.md#context-injection).
