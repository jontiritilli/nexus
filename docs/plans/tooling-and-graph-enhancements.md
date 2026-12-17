# Nexus Tooling and Graph Enhancements

Status: evaluated and ranked (2026-12-08); order approved; nothing started
Owner: Nexus maintainers
Started: 2026-12-08
Base: `master` at `2745922`
Follows: [memory-enhancements.md](memory-enhancements.md) (E0-E10)

This is the living backlog for making Nexus more useful for tooling and CLI
knowledge, and for moving it from an implicit similarity graph toward an
explicit one. Update the tracker table in the same commit that changes an
item's status, and record decisions under the item they affect.

## Process

1. **Capture** the candidate features (this document).
2. **Dive** into each one: confirm the problem, the design, the cost, and the
   risks against the code.
3. **Rate** each one's value-add using the criteria below.
4. **Stack rank** the features.
5. **Plan the implementation order**, accounting for dependencies between items.

No implementation starts before step 5 is agreed.

## Problem

Tooling and CLI knowledge (how to run a command, what a flag does, why a
command fails, which ticket transition id to use) is currently saved as
`context` or `pattern`. Nothing in retrieval knows it is about a tool.

Two consequences:

- **Retrieval misses.** Injection fires on `UserPromptSubmit` and
  `SessionStart` only. A memory about `tuggo lease add` surfaces only if the
  prompt happens to mention it. When Claude decides mid-turn to run the
  command, nothing is injected.
- **No structure.** The graph in `nexus viz` is derived: edges are cosine
  similarity above a threshold. The real relationships are limited to
  `supersedes`, `derived_from`, episode `memory_ids`, and code `citations`.
  Tools, services, repos, and tickets are not nodes, so there is no way to ask
  "everything that touches PROJ-1234" or "everything about tuggo".

## Current baseline

| Area | Today | Reference |
|---|---|---|
| Types | Closed set of five: `preference`, `pattern`, `context`, `style`, `decision` | `src/memory-schema.ts`, `docs/architecture.md` |
| Scope | Two tiers, `global` and `project`; project wins | `docs/architecture.md` |
| Domain | Free-form tags only; tag normalization lowercases and hyphenates | `src/vault.ts` |
| Injection triggers | `UserPromptSubmit` (keyword + vector), `SessionStart` (episodes, resend after `/clear`) | `docs/architecture.md`, `hooks/` |
| Dedupe | Each memory or core card is sent once per session | `src/session-injections.ts` |
| Relationships | `supersedes`, `derived_from`, `memory_ids` on episodes, `citations` | `src/memory-schema.ts`, `src/episodes.ts` |
| Graph | Derived from embeddings only (viz) | `src/viz/` |

## Candidate features

### T1. Domain axis (tool and domain namespaced tags)

Add a subject axis orthogonal to type. A tuggo gotcha can be a `pattern` or a
`decision`; "tooling" describes what it is about, not what kind of knowledge it
is.

- **Phase A (no frontmatter schema change, but needs an audit fix first):** a
  namespaced tag convention such as `tool:tuggo`, `tool:gradle`, `tool:jira`,
  `domain:cli`, and `ticket:proj-1234`. Extraction and `save_memory` suggest
  and normalize them.
- **Phase B (dropped for now):** a first-class frontmatter field. Premature
  until tags prove insufficient.
- **Enables:** T3 (tool-triggered injection), filtered `list_memories` and
  `search_memories`, and ticket linking (the useful part of T4).

Findings (2026-12-08, verified in code):

- The write path keeps colons: `normalizeMemoryTags` (`src/vault.ts:319`) only
  trims, lowercases, and hyphenates whitespace.
- The audit does not: `normalizeTag` (`src/audit.ts:140`) strips everything
  outside `[a-z0-9-]`, so `addTagActions` (`src/audit.ts:777`) would propose
  rewriting `tool:tuggo` to `tooltuggo` on every namespaced memory. The same
  fix is needed in audit-plan validation. This must land before any namespaced
  tag is written.

Decisions:

- The vocabulary is open (any `tool:<name>`) with alias handling. A closed list
  is a maintenance tax for one developer.
- Scope of step 2 also includes: a namespace hint in the extraction prompt
  (`src/extract.ts` tags schema), a tag filter on list and search, and a
  backfill of existing tooling memories through the audit or dream flow.
  Without the backfill, retrieval looks unchanged and the feature seems broken.

### T2. `procedure` memory type

A new type for runnable knowledge: commands that worked, ordered steps, and
known failure modes. Examples: rig setup, starting a local service, the Jira
Resolve transition id.

- Likely a `gotcha` flavor, or a field, for "this fails when X".
- Needs decay and prune rules. Procedures go stale when the tool changes, so
  they probably want citations or a `last_validated` check closer to code
  memories than to preferences.
- Needs a type mapping entry in the Claude Code harness table, and a type
  folder in the vault layout.

Findings (advisor review, 2026-12-08; the count of sites is not independently
verified):

- The five types are hardcoded in about ten places: `vault.ts`, `context.ts`
  (type order and labels; an unknown type may be dropped silently),
  `audit-plan.ts`, `extraction-actions.ts`, the MCP tool enums
  (`remember`, `recall`, `list`, `move`, `similar`), and viz colors. It also
  needs a vault folder, decay rules, and a migration.
- `pattern` plus a `tool:x` tag and a `procedure` tag gives about 80% of the
  value at a fraction of the cost.

Decision: deferred. Revisit only if tags prove insufficient.

Open questions (if revisited):

- Does a procedure decay like a `pattern`, or is it exempt like a `decision`?

### T3. Tool-triggered injection (`PreToolUse` / `PostToolUse`)

Inject on tool use, not just on prompts.

- A `PreToolUse` hook matches the Bash command (`tuggo`, `./gradlew`, `jira`)
  and injects memories tagged for that tool (depends on T1 Phase A).
- A `PostToolUse` hook on a failed command pulls relevant gotchas.
- The once-per-session dedupe already built keeps the cost low.

Findings (hook documentation check, 2026-12-08; a summarized read of
code.claude.com/docs/en/hooks.md, and the decision-control section was not read
in full):

- Confirmed: `PreToolUse`, `PostToolUse`, and a separate `PostToolUseFailure`
  event all accept `hookSpecificOutput.additionalContext`.
- Confirmed: hooks receive `session_id`, `cwd`, `tool_name`, and
  `tool_input.command`, so the existing session dedupe can be reused.
- Confirmed: a handler-level `if` field (for example `"if": "Bash(tuggo *)"`)
  prefilters by command. It runs the hook anyway when the command cannot be
  parsed, so the script must still verify the command itself.
- Confirmed: `additionalContext` is capped at 10,000 characters; the default
  command-hook timeout is 600s and can be set per hook.
- Confirmed: injected text is saved in the transcript, so it counts toward
  context until compaction. Keep it small and deduped.
- Inferred, not confirmed: the context arrives next to the tool result and is
  read on the next model request, so a `PreToolUse` injection probably does not
  reach the model before the command runs. It helps follow-up calls and
  retries, not the first call.
- Inferred, not confirmed: matching hooks run in parallel and each receives
  the original `tool_input`. This no longer matters: the `tok` rewrite hook was
  removed on 2026-12-08, so no other hook rewrites Bash commands.

Decisions (user, 2026-12-08): ship options A and B. Option C is not adopted.

| Option | Behavior | Status |
|---|---|---|
| A. `PostToolUseFailure` injection | When a Bash command fails, inject the gotchas for that tool | Adopted |
| B. `PreToolUse` first-use context | Once per session per tool, arrives with the result | Adopted |
| C. `PreToolUse` deny with reason once per tool | Memory is seen before acting, at the cost of blocking one command | Not adopted (heavy-handed) |

Design constraints:

- Read-only: `additionalContext` only, never `updatedInput`, and match on the
  original command.
- Keyword and tag match only, no embeddings. Exit fast when no known tool
  matches. Use a cached tool index so a cold start does not scan the vault.
- Latency target well under 1s per call.
- Reuse `session-injections.ts` for once-per-session-per-tool.
- Needs a new `context` CLI path that emits a `PreToolUse` or
  `PostToolUseFailure` envelope (today `src/cli/index.ts` emits only
  `UserPromptSubmit`), and a `src/setup.ts` hook entry plus `nexus init`
  migration (today it knows only `UserPromptSubmit`).
- A tokenizer must handle `cd x && tuggo ...`, pipes, and leading `VAR=x`.
- T3 can start with title and content matching before T1 lands, but that is
  noisy; T1 first is the plan.

Open questions:

- Does the context arrive before the tool runs? Not a gate: options A and B
  are designed for after-result delivery. Confirm the timing while building T3.
- Which tools are worth matching initially (`tuggo`, `tug`, `tug-eks`,
  `gradlew`, `jira`, `docker`)?

### T4. Typed edges and entities

Make tools, services, repos, and tickets into nodes with typed relations such
as `applies_to`, `depends_on`, `part_of`, and `relates_to`.

- Ticket IDs (`PROJ-1234`) would link memories and episodes, replacing the
  thread now rebuilt by hand across sessions.
- Retrieval could expand one hop: a hit on `tuggo` also pulls the rig-lease
  procedure.
- Viz could render real edges beside the similarity edges.

Finding (advisor review): ticket IDs are the only high-value entity, and a
`ticket:proj-1234` tag from T1 covers that for free. Full edges need a
sidecar index, audit hygiene, and viz work.

Decision: deferred; the ticket use case is folded into T1. Revisit only if tags
prove insufficient.

Open questions (if revisited):

- Storage: edges in frontmatter, a separate edge file, or a sidecar index?
  Markdown stays the source of truth, so edges must be reconstructible from it.
- Who creates edges: extraction, the user, or the dream pass?
- Edge hygiene: how audit detects dangling, duplicate, and stale edges.
- Whether one-hop expansion needs a relevance floor so it cannot flood
  injection.

### T5. Scope tier between global and project

Add a tier for knowledge shared by a family of repos (for example all Java
services, or all Gradle repos) without duplicating it per project or promoting
it to global.

Decision: deferred. Project versus global already covers a single developer,
and a new tier would touch `canonical_project_id` and the aliases.

Open questions (if revisited):

- Tier name and membership: explicit list of projects, a tag match, or derived
  from the git remote host?
- Conflict rule: extend to project > family > global.
- Interaction with project aliases and `canonical_project_id`.

### T6. Procedure extraction from transcripts

Extend extraction to propose `procedure` memories from repeated command
corrections and successful multi-step command sequences, queued for review
rather than saved directly.

Correction: this does not strictly depend on T2. It can emit `pattern` memories
tagged `tool:*`, so the edge is "needs T1, T2 optional". It needs the same write
safety as other extraction output: credential screening, near-duplicate
blocking, evidence refs; the existing extract safeguards are reusable.

Decision: ship "T6-lite" only, a prompt tweak in `src/extract.ts` so extraction
prefers command-correction lessons. Full signal detection is deferred.

Open questions:

- Signal quality: how to tell a deliberate sequence from incidental commands.
- Review path: audit queue, dream queue, or a new one.

## Value-add criteria

Each feature is rated 1 to 5 on each criterion during the dive, then stack
ranked. Ratings and notes go in the tracker.

| Criterion | Question |
|---|---|
| Retrieval impact | Does it surface a memory that is missed today? How often? |
| Daily friction removed | Does it remove a repeated manual step or re-explanation? |
| Correctness | Does it reduce stale or wrong guidance reaching the model? |
| Cost | Implementation size, schema impact, migration or backfill needed |
| Risk | Chance of noise, latency, or regression in existing injection |
| Leverage | Does it unblock other items on this list? |

## Dependencies

```mermaid
flowchart LR
    AF[Audit tag fix] --> T1[T1 Domain tags]
    T1 -->|soft| T3[T3 Tool-triggered injection]
    T1 --> T6[T6-lite extraction tweak]
    ST[setup.ts hook migration] --> T3
    T2[T2 procedure type] -.optional.-> T6
    T4[T4 Typed edges] -.deferred.-> T3
    T5[T5 Family tier]
```

Corrections from the dives: T1 depends on an audit fix; T1 to T3 is soft (T3 can
start on title and content matching, noisily); T2 to T6 is optional, not
required; T3 is coupled to `src/setup.ts` and the `nexus init` hook migration.

## Ratings

Scale 1 to 5. For Cost and Risk, 5 means good (cheap or safe). Source:
independent advisor review on 2026-12-08, reviewed against the code by the
primary author, who agreed on the top two and revised T2, T4, and T6 after the
advisor's findings (see each item).

| Item | Retrieval | Friction | Correctness | Cost | Risk | Leverage |
|---|---|---|---|---|---|---|
| T1 Domain tags (Phase A) | 3 | 3 | 2 | 4 | 4 | 5 |
| T3 Tool-triggered injection | 5 | 5 | 3 | 3 | 2 | 2 |
| T2 `procedure` type | 2 | 3 | 3 | 1 | 2 | 3 |
| T4 Typed edges | 3 | 2 | 1 | 1 | 2 | 2 |
| T6 Procedure extraction | 3 | 4 | 2 | 2 | 2 | 1 |
| T5 Family tier | 2 | 2 | 1 | 2 | 3 | 1 |

## Tracker

| Item | Rank | Status | Decision / notes |
|---|---|---|---|
| T1 Domain tags | 1 | approved, not started | Audit fix first; open `tool:` vocabulary; extraction hint; tag filter; backfill. Phase B dropped. |
| T3 Tool-triggered injection | 2 | approved, not started | Options A (`PostToolUseFailure`) and B (`PreToolUse` first use). Option C not adopted. |
| T6 Procedure extraction | 3 | approved as T6-lite | Prompt tweak only. |
| T2 `procedure` type | 4 | deferred | Cost is about ten hardcoded sites; tags give most of the value. |
| T4 Typed edges and entities | 5 | deferred | Ticket use case folded into T1. |
| T5 Family scope tier | 6 | deferred | Low pain for one developer. |

## Implementation order

Approved by the user on 2026-12-08. The hook spike was dropped the same day
when `tok` was removed (it existed only to test interaction with the `tok`
rewrite hook).

1. **T1 Phase A:** fix `normalizeTag` in `src/audit.ts` and the audit-plan
   validators to allow `:`; add the namespace hint to the extraction prompt;
   open `tool:` vocabulary with aliases; tag filter on list and search;
   backfill existing tooling memories.
2. **T3:** Bash-only hooks. `PostToolUseFailure` (A) and first-use
   `PreToolUse` (B), keyword and tag match, once per session per tool,
   read-only, latency well under 1s, plus the `setup.ts` and `nexus init`
   migration.
3. **T6-lite:** prompt tweak in extraction for command-correction lessons.
4. **Revisit T2 and T4** only if tags prove insufficient. T5 stays deferred.

### Risks

1. The audit mangling namespaced tags unnoticed on the next apply. Mitigated by
   doing the audit fix first, with a test.
2. T3 latency or noise on every Bash call. Mitigated by the fast no-match exit,
   the cached tool index, and once-per-session-per-tool.
3. No backfill, so retrieval looks unchanged. Mitigated by including it in
   step 2.

## Out of scope for this plan

- Replacing Markdown as the source of truth, or moving to a graph database.
- Changes to the audit migration pipeline beyond detectors needed by an
  accepted item.
- Changes to the decay and reinforcement model unless an accepted item needs a
  type-specific rule.
