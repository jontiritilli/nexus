# Decision: Nexus owns memory extraction and injection

Date: 2026-07-08

## Decision

Nexus owns durable-fact extraction and context injection. TOK's built-in memory extraction is disabled via `tok memory extraction false`.

## Rationale

- Nexus has a richer memory lifecycle: confidence decay, semantic dedup at save time, per-memory feedback (`feedback_memory`), confidence-weighted aging, and vector-similarity injection.
- Nexus injects context per-prompt via the UserPromptSubmit hook with both keyword and semantic ranking.
- Running two extractors creates duplicates and competing signals, degrading both systems.
- TOK retains its primary value (command-output token compression) and its inject-only role (context is still pulled from Nexus via the hook).

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| Keep both extractors | Duplicates and competing signals |
| TOK owns extraction | Nexus lifecycle is richer; the system being actively invested in should own it |

## Operational checklist

- [x] `tok memory extraction false` — run on this machine to disable TOK extraction
- [x] `tok memory status` — verify extraction shows disabled
- [x] `nexus init` — warns at runtime if TOK extraction is re-enabled

## Verification

Run `tok memory status` and confirm the output does not show extraction enabled. If `nexus init` is run after re-enabling tok extraction, it should print a one-line warning recommending `tok memory extraction false`.
