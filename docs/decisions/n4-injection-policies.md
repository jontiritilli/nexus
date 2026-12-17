# Decision: Two injection policies and compact-first search

Landed on `main` on December 17, 2026. The [work package history](../plans/n4-work-plan.md#delivery-and-verification) lists the commits and acceptance results.

Parent: [N4 work plan](../plans/n4-work-plan.md) and [N4 in the tracker](../plans/local-first-enhancements.md#n4-focus-personal-recall-on-relevant-facts).

## Decision

Retire the `never` injection policy. Keep `automatic` and `on_request`. Agents read `on_request` records on deliberate request with no confirmation step. Deliberate search returns compact hits first.

## Context

`never` hid a record from MCP search, list, and get. `personal` records at `on_request` were already readable by agents. So `never` bought little protection against an agent with file or CLI access, and it made legitimate recall fail. Search also returned every body, so a title lookup loaded healthcare and compensation text it did not need.

## Decisions and rationale

| # | Decision | Rationale |
|---|---|---|
| D1 | Map every `never` record to `on_request`, `restricted` included. The preview lists `restricted` records separately. No extra confirmation gate. | One rule is simpler to reason about than a per-label exception. The owner approves the plan, and the separate list makes the widening visible. A second gate would add friction without adding a control the owner lacks. |
| D2 | The `sensitive-content` audit action writes `restricted` plus `on_request`, stays review-required, and states that the body is agent-retrievable. | `never` is gone, so the action needs a valid policy. It must not imply a hidden body. The fix for a leaked credential is removal, and the text says so. |
| D3 | An unreadable or legacy `never` policy resolves to `on_request` on read and is not rewritten. Unknown sensitivity still resolves to `restricted`. | Reads must not mutate files. A malformed policy used to hide a record from agents. Now the agent can read it, and it still never enters automatic prompts. This is a deliberate loosening of the old fail-closed rule for agents. The automatic path stays closed. |
| D4 | Writes that pass `never` are rejected with a message naming `on_request`. Old files and old audit plans still read. | New data uses the new enum. Existing data and plans keep working. Rollback is the only writer of the legacy value. |
| D5 | `search_memories` and `similar_memories` return compact hits. `include_content` (default `false`) restores bodies. | Cuts unrelated body text from every lookup. The agent fetches needed bodies with `get_memory`. This changes the response shape for existing clients, so it is the main compatibility risk. |
| D6 | `confidential` and `restricted` default to `on_request`. | Defaults must be valid under the two-value enum. Sensitivity stays a label and no longer implies hiding. |
| D7 | `on_request` to `automatic` stays blocked for extraction and dream. Audit and repair can change it with review. | Model-driven paths must not widen what enters prompts. A human-reviewed action can. |

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| Keep `never` for `restricted` only | Keeps a hiding mechanism that does not stop local access, and keeps two code paths. |
| Require user confirmation before an agent reads `on_request` | Interrupts the user for data the agent can already read. |
| Map `restricted` records to `automatic` | Would put them in every prompt. |
| Leave search returning bodies | Loads unrelated sensitive text on every lookup. |
| Hide legacy and malformed policies on read | Keeps the failure mode D3 removes. |

## Consequences

- Agent access widens for former `never` records. Prompt injection eligibility does not change.
- Existing MCP clients that read bodies from search must pass `include_content: true` or call `get_memory`.
- Migration is a reviewed [`policy-migration`](../audit-and-repair.md#migrating-legacy-never-policies) audit action with snapshot and rollback. Provenance source is `backfill:N4`.
- See [privacy](../privacy.md#legacy-never-and-fail-closed-behavior) and [MCP tools](../mcp-tools.md#compact-first-search).

## Verification

All 11 [functional scenarios](../../scripts/n4-harness/README.md) passed at `acba776`. Compact search retained the role summary and omitted unrelated bodies. A benefits comparison fetched both plans individually. These two follow-up reads increased the total response from 1,468 bytes for one full search to 2,392 bytes for compact search plus both reads. The extra cost buys control over which bodies enter the conversation.

The migration rehearsal used a disposable synthetic vault. The [owner workflow](../audit-and-repair.md#migrating-legacy-never-policies) remains a separate reviewed action.
