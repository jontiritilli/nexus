# Nexus Memory Enhancements

Status: E0 through E10 completed on 2026-11-13
Owner: Nexus maintainers
Started: 2026-11-12
Base: `main` at `dfd934b` (v1.1.0-rc.2)
Follows: [memory-system-upgrades.md](memory-system-upgrades.md) (P0–P4)

This record covers enhancements identified by comparing Nexus with GitHub
Copilot Memory, Copilot Dreaming, and Honcho v3. See the [plan index](index.md)
for current work.

## Objective

Move Nexus from "memories that are stored safely" to "memories that stay
correct on their own":

- memories about code are checked against the code before they are used;
- reinforcement comes from validated use, not from being retrieved;
- consolidation happens in the background with an auditable run log;
- injected context is budgeted, complete, and anchored by a small core card.

## Sources reviewed

| Source | Key mechanisms borrowed |
|---|---|
| [Copilot Memory](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory) | File + line citations validated against the current branch; up/down votes drive selection and retirement; 90-day expiry reset only on upvote, not retrieval; secret and control-token rejection at write time; root-agent-only writes |
| [Copilot Dreaming](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-dreaming) | Scheduled background curation; dedup and outdated-guidance correction; Added / Updated / Removed run log with before/after; instruction-file changes proposed as PRs, memory changes applied directly |
| [Honcho v3](https://honcho.dev/docs/v3/documentation/introduction/overview) | Dreams gated by threshold (50 new conclusions) + cooldown (8 h) + idle timer (60 min); explicit / deductive / inductive conclusion levels with `source_ids`; capped peer card (40 facts, `INSTRUCTION:` / `PREFERENCE:` prefixes); per-(observer, observed) collections; token-budgeted context; evidence collated from what was actually read |

## Current baseline (relevant gaps)

| Area | Today | Reference |
|---|---|---|
| Evidence | `evidence_refs` are transcript turn UUIDs only; nothing validates against code | `src/memory-schema.ts`, `src/extract.ts:159` |
| Reinforcement | Injection touches `last_accessed`; reinforcement keys off `access_count`; prune horizon uses access | `src/vault.ts` (~1660, ~1726) |
| Consolidation | `nexus reflect` and `audit` are manual only | `src/reflect.ts:253`, `src/audit.ts` |
| Injection | First line (100 chars) per memory; no token budget; ad hoc "top 3 global weight ≥ 0.7" | `src/cli/index.ts:483-672` |
| Write path | `saveMemory` does no dedup or content screening (extraction dedups at cosine ≥ 0.9) | `src/vault.ts:309`, `src/extract.ts:42` |
| Derivation | No notion of explicit vs. inferred memories or links between them | — |
| Scope | Project from first path segment under `~/dev`; no writer identity; extraction parses Claude transcripts only | `src/project.ts:23`, `src/extract.ts` |

## Tracker

Priority: **H** do next, **M** after H items land, **L** opportunistic.
Status: `proposed` → `designing` → `in progress` → `in review` → `done` (or `dropped`).
Backfill: whether existing memories need a reviewed migration to benefit
(`required`, `optional`, `none`); details in
[Existing memories](#existing-memories-retain-and-enhance). An item is not
`done` until its backfill status is also `done` or `n/a`.

| ID | Enhancement | Inspired by | Priority | Depends on | Status | Backfill | Backfill status | PR | Notes |
|---|---|---|---|---|---|---|---|---|---|
| E0 | Stable audit fingerprint (prerequisite) | — | H | — | done | none | n/a | — | Exclude volatile access/decay fields from `fingerprintVault` so backfill plans survive hook turns |
| E1 | Validated-use feedback from extraction | Copilot votes; Honcho evidence | H | — | done | optional | n/a | — | Extractor emits helpful/wrong/stale verdicts for memories injected that turn |
| E2 | Code citations with read-time validation | Copilot citations | H | — | done | required | done | — | `citations[]` field; cheap file/symbol check before injection |
| E3 | Expiry and prune keyed to validated use | Copilot 90-day upvote-reset | H | E1 | done | required | done | — | Replace access-based horizon with `last_validated`; grace period (D4) |
| E4 | Token-budgeted, full-content injection | Honcho `context(tokens)` | M | — | done | optional | n/a | — | Budgeted assembly; full body or summary instead of 100-char first line |
| E5 | Core card (always-injected, capped) | Honcho peer card | M | E4 | done | required | done | — | ≤ 40 short prefixed lines per scope |
| E6 | Background dream pass with run log | Copilot Dreaming; Honcho dreams | M | E1, E3 | done | required | done | — | Gated on threshold + cooldown + idle; see open decision D1 |
| E7 | Write-time guards | Copilot secret/control-token filters | M | — | done | required | done | — | Secret + control-token rejection; near-duplicate warning in `save_memory` |
| E8 | Derivation levels and source links | Honcho explicit/deductive/inductive | L | E6 | done | optional | n/a | — | `level` + `derived_from[]`; induction needs ≥ 2 sources |
| E9 | Writer identity and Codex extraction | Copilot root-agent writes; Honcho observers | L | — | done | optional | n/a | — | `observer` field (claude / codex / subagent); Codex transcript parser |
| E10 | Git-remote project scoping | Copilot repo scope | L | — | done | required | done | — | Derive `canonical_project_id` from remote, fall back to directory |

## Existing memories: retain and enhance

The current vault is the most valuable asset in Nexus. Every enhancement must
keep existing memories readable, unharmed, and eligible to gain the new
capability, not just apply to memories created after it ships.

### Rules for every backfill

1. **Absent means legacy, not invalid.** New fields are optional. A memory
   without `citations`, `last_validated`, `level`, or `observer` behaves exactly
   as it does today until a backfill or normal use fills the field in.
2. **No enhancement deletes or demotes existing memories on rollout.** New
   pruning, validation, or guard logic does not act on legacy memories until
   their backfill has been reviewed and applied, or the grace period (D4) ends.
3. **Backfills use the P2 audit pipeline.** Each one ships as an
   `nexus audit` detector and plan: `analyze → plan → review → apply`, with a
   vault snapshot, a stable plan hash, a journal, and `rollback`. No writes at
   startup or during retrieval. Known blocker: `fingerprintVault`
   (`src/audit-plan.ts:216`) hashes volatile access/decay frontmatter, so any
   hook-injected turn between `plan` and `apply` invalidates the plan. Fix this
   (exclude `last_accessed`, `access_count`, `weight`, `last_decayed` from the
   fingerprint) before the first backfill ships (done in E0).
   Backfills are run in bulk with `nexus audit run`, which repeats
   analyze → approve safe → apply until nothing safe remains and leaves the
   rest pending for review. Rehearse first with `--rehearse --apply`.
4. **Enhance before retiring.** When a legacy memory fails a new check, the
   first proposal is a repair (add a citation, rewrite, rescope, split). Archive
   is the fallback; hard delete is never proposed by a backfill.
5. **Rehearse on a copy.** Each backfill is run against a copied vault first and
   the result is recorded below before it is applied to the live vault.
6. **Provenance for every change.** Backfill writes record source
   `backfill:<item-id>` so changes can be filtered and reverted by item.

### Per-item backfill

| ID | Existing-memory impact | Backfill approach | Without backfill |
|---|---|---|---|
| E1 | No past verdicts exist | Optional: seed `helpful` signals from existing `feedback_memory` provenance; optionally replay extraction over retained transcripts using historical `metrics.jsonl` injection records | Memories start collecting verdicts on next injection |
| E2 | No memory has code citations | Detector finds repo-related memories (by project, tags, and file/command/symbol mentions), searches the project for matching paths and symbols, and proposes `citations`; ambiguous ones go to human review | Legacy memories are injected without validation, as today |
| E3 | Switching horizons could prune many memories at once | Seed `last_validated` from the latest of `helpful` feedback, `last_accessed`, and `created`; a grace period (D4) blocks validation-based pruning of legacy memories | Not applicable: would cause mass pruning, so backfill is required before enabling |
| E4 | Many memories lack a `summary` | Detector proposes a `summary` for memories whose body would exceed the per-item budget | Falls back to first line, as today |
| E5 | No cards exist | Propose initial cards per scope from active high-weight preferences and patterns; reviewed by hand before first use | Keeps current "top 3 global" heuristic |
| E6 | Corpus has never been consolidated in the background | First dream run over the existing corpus runs in proposal-only mode, batched by scope and type, regardless of D1 | — |
| E7 | Existing memories may already contain secrets or control tokens | Run the new guards as an audit detector (extends the P2 `sensitive` detector); propose redaction first, then raising `sensitivity` / `injection_policy`, archive last | Guarded on write only; legacy content is unscanned |
| E8 | Unknown how existing memories were derived | Leave `level` absent (= unknown); dream pass may propose `level` and `derived_from` for clear cases | Treated as unknown |
| E9 | Writer unknown | Infer `observer` from `evidence_refs` transcript paths and provenance events where possible; otherwise leave absent | Treated as unknown |
| E10 | Project IDs change from directory slug to git remote | Audit migration maps each existing project slug to its remote-derived ID, moves files, and keeps the old slug as an alias so nothing becomes unreachable | Old and new IDs would split one project; backfill required before enabling |

### Backfill log

Record each rehearsal and live apply here.

| Date | Item | Vault | Plan hash | Proposed | Applied | Rolled back | Notes |
|---|---|---|---|---|---|---|---|
| 2026-11-12 | baseline (pre-E1) | rehearsal copy | `6bc72df0…` | 23 | 12 (11 schema-upgrade, 1 tag-normalization) | — | First `audit run --rehearse --apply`; converged in 2 passes; 11 left for review (4 semantic-duplicate, 3 stale, 2 compound, 1 empty, 1 prose-supersession) |
| 2026-11-12 | baseline (pre-E1) | live | `a1d3317e…`, `19dc6dfa…` | 23 | 12 safe + 4 reviewed (3 archive, 1 delete) | — | Remaining 7 resolved by hand: 4 duplicate pairs were already linked (detector now skips lineage), 1 supersession link, 3 compound splits (02c93760 → 6, c5a7c183 → 6, 13e09053 → 2) with inbound wikilinks repointed. Final `audit run`: 0 proposed |
| 2026-11-13 | E2 | rehearsal, then live | `2a96b7fa…` | 38 | 38 citation-backfill | — | Rehearsal first proposed 42; build output, logs, archives, and `.env` paths excluded before live. All 38 cited memories validate |
| 2026-11-13 | E3 | rehearsal, then live | — | 237 | 235 validation-backfill + 2 citation-backfill | — | Prune candidates 0 before and 0 after, confirming the seed preserves eligibility |
| 2026-11-13 | E7 | live (read-only scan) | — | 0 | — | — | `sensitive-content` with the shared guard patterns flagged nothing across the vault |
| 2026-11-13 | E10 | live | `40625654…` | 38 | 38 project-id-migration | — | All 38 are `sorcery` -> `deckromancy` (the repo directory is `sorcery`, its remote is `deckromancy`). Applied after review (plan `40625654…`, snapshot kept): all 38 moved, alias `sorcery` -> `deckromancy` written, fresh analyze shows 0 migration or scope actions |

## Items

### E1 — Validated-use feedback from extraction

**Why:** Being injected is not evidence of usefulness. The extractor already
reads every new turn, and `~/.nexus/metrics.jsonl` records which memories were
injected, so it can judge whether they were used, contradicted, or ignored.

**Acceptance criteria:**

- Extraction input includes the IDs and text of memories injected during the
  turns it processes.
- The extraction plan may return `feedback` actions (`helpful` / `wrong` /
  `stale`) that cite turn UUIDs; validation rejects uncited verdicts.
- Feedback applies through the existing `feedback_memory` path and is recorded
  in provenance with source `extraction`.
- Memories that were injected but not referenced receive no verdict (silence is
  not a downvote).
- Covers the pending "retrieval metrics attribution" item from P3.

### E2 — Code citations with read-time validation

**Why:** Copilot's central safeguard. Memories about conventions, commands, or
architecture rot silently when code changes.

**Acceptance criteria:**

- Schema gains optional `citations: [{ file, line_start?, line_end?, symbol?, commit? }]`,
  backward compatible with schema v2.
- Extraction prompt asks for citations when a memory describes repository code.
- Before injection, cited files are checked for existence (and the symbol, when
  given, by a bounded text search). Check cost is bounded per hook call.
- Failing memories are not injected, are flagged in `status`/viz, and count as
  a `stale` signal (via E1/E3), never a hard delete.
- `nexus audit` gains a citation-validity detector.

### E3 — Expiry and prune keyed to validated use

**Why:** Copilot resets expiry only on upvote; Nexus currently extends life on
retrieval, which keeps frequently injected but wrong memories alive.

**Acceptance criteria:**

- New `last_validated` timestamp, set by `helpful` feedback or a passing
  citation check.
- Prune horizon and reinforcement use `last_validated` (falling back to
  `created`), not `last_accessed`.
- `decision` memories keep their never-decay exemption.
- `status --stale-details` explains decisions in terms of validation age.

### E4 — Token-budgeted, full-content injection

**Acceptance criteria:**

- Context assembly takes a token budget (configurable; default sized well
  under the hook output cap).
- Memories are injected in full when they fit, otherwise by `summary`, never by
  an arbitrary first-line truncation.
- The budget split between core card (E5), keyword, semantic, and episode
  sections is configurable and reported in metrics.

### E5 — Core card

**Acceptance criteria:**

- Per scope (global, each project), a card of at most 40 short lines prefixed
  `INSTRUCTION:`, `PREFERENCE:`, or `TRAIT:`, stored as Markdown.
- Always injected first, within the E4 budget.
- Editable by hand; maintained by the dream pass (E6) with before/after in the
  run log.
- Replaces the "top 3 global with weight ≥ 0.7" heuristic.

### E6 — Background dream pass with run log

**Why:** `reflect` and `audit` work but only run when someone remembers to run
them. Both reference systems run curation in the background.

**Acceptance criteria:**

- Triggered from the Stop hook only when all gates pass: ≥ N new or changed
  memories since the last run, cooldown elapsed, and no activity for the idle
  window (defaults configurable; Honcho uses 50 / 8 h / 60 min).
- Never runs concurrently; manual `nexus dream` bypasses gates but not the lock.
- Each run writes a record to `_provenance` with status, summary, and every
  change as Added / Updated / Removed with before/after text; viz shows runs.
- Instruction files (`CLAUDE.md`, `AGENTS.md`) are only ever proposed as diffs.
- Apply policy follows decision D1.

### E7 — Write-time guards

**Acceptance criteria:**

- `saveMemory` rejects content matching secret patterns (tokens, keys,
  credentials) and model-control tokens, with a clear error.
- `save_memory` returns near-duplicate matches (same similarity threshold as
  extraction) so the calling agent can merge instead of duplicating.
- Guards apply to MCP, CLI, extraction, and import paths alike.

### E8 — Derivation levels and source links

**Acceptance criteria:**

- Optional `level: explicit | deductive | inductive` and `derived_from[]`.
- Inductive memories require ≥ 2 sources; confidence reflects source count.
- Deleting or superseding a source flags dependents for review rather than
  cascading deletes.

### E9 — Writer identity and Codex extraction

**Acceptance criteria:**

- Memories record `observer` (agent and harness) on create and update.
- Optional policy restricting writes to root agents.
- Extraction parses Codex transcripts in addition to Claude Code JSONL.

### E10 — Git-remote project scoping

**Acceptance criteria:**

- `canonical_project_id` derives from the normalized git remote when present,
  falling back to the current directory rule.
- Existing project memories map to the new IDs through a reviewed audit
  migration (P2 tooling), not at startup.

**Decisions (2026-11-13):** the ID is the repo name from the remote URL
(`git@github.com:acme/Nexus.git` -> `nexus`). The remote is `origin`, else the
first remote alphabetically. Any git repo with a remote gets a project scope,
including repos outside `~/dev`; without a remote the `~/dev` first-segment
rule applies, and non-git directories outside `~/dev` stay global. Old slugs
are kept as aliases in `{vault}/_config/project-aliases.json` (old -> new,
one hop). `normalizeProjectId` resolves through the aliases, which are loaded
whenever the vault is read from disk and at the start of an audit.

**Migration:** the `project-id-migration` audit action (review required,
medium risk) moves each project memory whose directory slug differs from its
remote-derived ID, and writes the alias when the first move applies. Plan
snapshots include the alias file, so `audit rollback` removes it. Once an alias
exists, stray memories under the old slug are caught by `scope-normalization`.

## Decisions

| ID | Question | Options | Affects | Status |
|---|---|---|---|---|
| D1 | May the dream pass apply changes without review? Principle 4 of the upgrade plan requires retroactive changes to be proposed first. | (a) Proposal-only, queued for `audit review`; (b) auto-apply low-risk classes (exact duplicates, failed citations, expired) with snapshot + rollback, propose the rest; (c) auto-apply everything with run log | E6 | decided 2026-11-13: (b), limited to the audit's low-risk, review-free actions; instruction-file diffs and LLM merge proposals are deferred |
| D2 | Should failed citation checks block injection or only annotate it? | Block / annotate with a warning / block only after N consecutive failures | E2 | decided 2026-11-13: block only when every resolvable citation fails; annotate partial drift; never archive or delete |
| D3 | Default token budget for injection | Fixed default vs. derived from hook cap | E4 | decided 2026-11-13: fixed 1,500 tokens (~6,000 chars, under the 10,000-char hook cap); override with `--budget` or `NEXUS_CONTEXT_BUDGET`. Sections share the budget in rank order rather than fixed splits; addendum 2026-12-17: default is now 2,200 estimated tokens, estimated conservatively (2.5 characters per token for plain Latin text, higher cost for IDs and punctuation, slightly over one token per CJK character) |
| D4 | Grace period before validation-based pruning applies to legacy memories | e.g. 90 days after E3 backfill; until reviewed; never (legacy pruned only by the old rule) | E2, E3 | decided 2026-11-13: no separate window; the backfill seeds `last_validated` from last access, so each memory keeps its full current horizon |

## Principles carried forward

All non-negotiable principles from
[memory-system-upgrades.md](memory-system-upgrades.md#non-negotiable-principles)
apply. In particular: Markdown remains the source of truth, no migration
writes during retrieval, and every mutation preserves identity and emits
provenance.

## Change log

| Date | Change |
|---|---|
| 2026-11-12 | Initial backlog from Copilot Memory / Dreaming / Honcho review |
| 2026-11-12 | Added existing-memory backfill rules, per-item backfill, backfill log, and D4 |
| 2026-11-12 | E0 done; added `nexus audit run` as the bulk backfill runner; first rehearsal logged |
| 2026-11-12 | E1 implemented (in review); backfill marked n/a: legacy injections carry no session ID, so there is nothing to replay |
| 2026-11-13 | E1 done; E2 done with D2 decided and citation backfill applied |
| 2026-11-13 | E3 done with D4 decided; reinforcement now requires validated use |
| 2026-11-13 | E4 done with D3 decided; backfill n/a because summaries are already materialized for every memory |
| 2026-11-13 | E5 done; global card approved by the user |
| 2026-11-13 | E6 done with D1 decided; first live run gated on idle time |
| 2026-11-13 | E7 done; corpus scan with the new patterns found no stored credentials or control tokens |
| 2026-11-13 | E8 done; backfill n/a: legacy memories keep an absent (unknown) level, new levels come from extraction and explicit saves |
| 2026-11-13 | E9 done. Root-agent-only writes dropped: MCP exposes no subagent signal. Attribution backfill skipped; legacy memories stay unattributed |
| 2026-11-13 | E10 implemented; 38 `sorcery` memories migrated to `deckromancy` on the live vault |
