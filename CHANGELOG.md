# Changelog

## 1.1.0-rc.3

### Memory quality
- Extraction judges injected memories and records helpful, wrong, and stale verdicts (E1).
- Memories can carry code citations, checked for existence before injection (E2).
- Expiry and pruning key off validated use instead of access; creation counts as the first validation (E3).
- Memories record a derivation level (explicit, deductive, inductive) and their source links (E8).
- Memories record which writer produced them (claude, codex, subagent), and extraction reads Codex transcripts (E9).

### Injection
- Injected memories render in full within a token budget instead of a 100-character first line (E4).
- Each scope can have an approved, always-injected core card (E5).

### Write safety
- Saves reject credentials and control tokens, and block near-duplicate saves (E7).

### Background curation
- `nexus dream` runs a gated background pass that applies safe audit repairs, queues the rest for review, and logs every change (E6).
- Audit fingerprints ignore volatile access and decay fields, and `nexus audit run` runs backfills in bulk (E0).

### Project scoping
- Project IDs derive from the git remote and fall back to the directory name; old IDs resolve through vault-level aliases (E10).
- The `alias-stale` audit action proposes removing malformed project aliases (empty target, or target equal to the old slug). It is review-only and never auto-approved. Unused but valid aliases are kept.
- Tag normalization turns dots into hyphens (`3.0.0` becomes `3-0-0`, `example.js` becomes `example-js`) instead of deleting them.
- Prose supersession no longer fires on an option list of verbs such as "(merge, supersede, or save as new)".

### Injection
- Each session now receives a memory or the core card once, not on every turn. A session's record is cleared by a new `nexus session-start` SessionStart hook after `/clear` or compaction, so nothing is lost when context is dropped. In an 8-turn test this cut injected tokens by 58%.
- Weak keyword matches are dropped by a relevance floor (below 8, or below 40% of the best score). Override with `NEXUS_CONTEXT_MIN_SCORE` and `NEXUS_CONTEXT_RELATIVE_SCORE`.
- Upgrade note: run `nexus init` once to register the new `session-start` hook. Without it, deduplication still works, but memories are not resent after compaction.

### Audit workflow
- `nexus audit plan`, `review`, and `apply` list the known plans and ask you to choose one when no path is given. `audit analyze` now saves its plan to the vault's `_migrations/plans/` instead of the current directory.
- `nexus audit review` with no flags steps through the pending actions one at a time, showing the memories involved and the exact change, then offers to apply. `audit plan` shows the same detail. A prose-supersession finding is now a real supersede action you can approve, and `review --approve` refuses findings that need a change by hand instead of accepting them and failing at apply.
- `nexus audit clean` deletes plans and run plans older than a given age (default 7 days), with `--dry-run`. It never touches reports, journals, or snapshots, so rollback keeps working.

### Fixes
- Claude Code `apiKeyHelper` and gateway settings are reused for Cortex extraction.
- The audit no longer reads the purpose-sense "used to" as prose supersession.
- `nexus init --vault` now keeps other settings in the config file instead of replacing it.

### Upgrade notes
- Backfills for existing memories: citations (E2), validation timestamps (E3), sensitive-content scan (E7), and the project ID migration (E10) run through `nexus audit run` (rehearse first with `--rehearse`). Core cards (E5) are drafted with `nexus card seed` and approved with `nexus card approve`, and the first dream run (E6) is `nexus dream`. E1, E4, E8, and E9 need no backfill.
- Existing project slugs move to remote-derived IDs through the `project-id-migration` audit action. It writes `project-aliases.json` in the vault so old slugs stay reachable, and it can be rolled back.
- A new optional `dream` block in `~/.nexus/config.json` controls background curation. Omitted keys use defaults. Set `"enabled": false` or `NEXUS_DREAM=off` to disable it. See docs/dreaming.md.
- `nexus init --vault <path>` now changes only `vaultPath`. Configs edited before this fix may need the `dream` block re-added.
- Backfill plans made before this release have outdated fingerprints; regenerate them.
