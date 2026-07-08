# Plan: Retrieval and Cost Hardening

Status: All phases implemented (2026-07-08); metric gates T1.9, T1.10, T2.8, T3.6 pending real-world data
Branch base: main
Written: 2026-07-08
Testing: every phase has a test matrix with per-item gates in [testing-plan.md](./testing-plan.md). A phase's unit and integration items must pass before its PR merges; its metric items must pass before the next phase starts.

## Background

An architecture review (2026-07-08) found that Nexus is sound but its core value proposition, semantic retrieval, is switched off in the hot path, and its LLM usage is more expensive than it needs to be. Findings, in priority order:

1. The UserPromptSubmit hook (`nexus context --hook`) deliberately excludes vector search based on a documented "2s Claude Code hook timeout". The actual default timeout for UserPromptSubmit hooks is far higher (30s per current Claude Code docs, with a 10,000 character output cap). The constraint that pushed semantic search out of the injection path appears to be wrong. Today the vector store only earns its keep in extract-time dedup and explicit `similar_memories` MCP calls.
2. `nexus extract` fires one `claude-sonnet-4-6` call per Stop event with no system prompt, no prompt caching, and no usage logging. Haiku is very likely sufficient for transcript extraction.
3. `nexus reflect` sends the entire vault in a single prompt with no size bound. Fine now, breaks at scale.
4. Nexus and TOK (`tok memory`) both extract durable facts and inject context. One system should own memory extraction.

This plan enacts those fixes. Each phase is one PR. Each phase is self-contained (file paths and line references included) so context can be cleared between phases. Commits within a phase are listed in order; each should build and pass `pnpm lint` and `pnpm test` independently.

## Decisions made in this plan (flagging tradeoffs, not deciding silently)

| Decision | Choice | Alternative considered | Rationale |
|---|---|---|---|
| Semantic search in hook: inline vs daemon | Inline (accept ~1s embed model cold load per prompt) | Long-lived embed daemon with socket | Simplicity first. Metrics from Phase 1 commit 1 tell us the real p95. If p95 exceeds ~1.5s, a daemon becomes a follow-up phase. |
| Extract model | `claude-haiku-4-5`, overridable via config | Keep sonnet | Extraction is classification plus summarization over short transcripts. Haiku is roughly 1/10 the cost. Override preserved for quality regression escape hatch. |
| Prompt caching for extract | Add system prompt split, but treat caching as best-effort | Aggressive cache_control tuning | The static rules block is ~500 tokens, below the minimum cacheable prefix (1024 tokens on most models, 2048 on Haiku 4.5). Caching may be a no-op until the prefix grows. The system/user split is still correct structure and enables caching later. Usage logging (Phase 2 commit 4) gives real numbers before optimizing further. |
| Reflect bounding strategy | Batch by estimated token budget, grouped by type | Truncate to top N memories | Truncation silently skips memories, which defeats the purpose of consolidation. Batching by type keeps likely-redundant memories in the same batch so merge detection still works. Cross-type redundancy is rare enough to accept. |
| Memory extraction ownership | Nexus owns extraction and injection; disable `tok memory` extraction | Keep both, or TOK owns | Nexus is the system being invested in, has richer lifecycle (decay, confidence, feedback), and per-prompt semantic injection. TOK keeps its command-output filtering role. If you disagree, Phase 4 is where to change course; nothing earlier depends on it. |

## Phase status tracker

Update this table as phases land. This is the first thing to read after a context clear.

| Phase | Commit | Status |
|---|---|---|
| 1. Semantic search in the context hook | `f518c1a` | unit+integration tests pass; T1.7, T1.8 todo; metric gates T1.9, T1.10 pending |
| 2. Extract cost reduction | `8add627` | unit tests pass; T2.7 spot-check pending; metric gate T2.8 pending |
| 3. Reflect bounding | `eb4794c` | unit tests pass; T3.5 integration pending; T3.6 manual pending |
| 4. Memory ownership and docs cleanup | `7cc4431` | decision recorded; T4.1 unit + T4.2 manual pending |

---

## Phase 1: Semantic search in the context hook

Goal: the UserPromptSubmit injection path uses vector similarity, not just keyword scoring, and we have timing data proving it fits the hook budget.

Key files: `src/cli/index.ts` (context command, ~lines 289-440), `src/setup.ts` (hook registration), `src/metrics.ts`, `src/embeddings.ts`, `docs/architecture.md`, `docs/memory-management.md`.

### Commit 1: `feat(metrics): record embed cold-load and search timings in injection metrics`

- In the `context` command, time three spans separately: embed model load plus query embed, LanceDB search, total. Add fields to the record written by `recordInjection` (`src/cli/index.ts:433`): `embedMs`, `searchMs`, `semantic: boolean`.
- No behavior change. This is the measurement baseline: run a few days of real usage before and after commit 3 and compare.

### Commit 2: `feat(context): unify semantic hits with ranking filters`

Today the `--semantic` path (`src/cli/index.ts:340-355`) appends raw vector hits with no confidence gate, while keyword search excludes `confidence < 0.5`. Fix the asymmetry:

- Extract the semantic merge block into a helper.
- Filter semantic hits to `confidence >= 0.5` (load the Memory via the id map, check the field).
- Keep keyword results ranked first, then semantic-only hits by similarity score. Dedup by id as today.
- Unit test the helper (filtering, dedup, ordering).

### Commit 3: `feat(setup): enable semantic search in the UserPromptSubmit hook, migrating stale hook entries`

- Change the hook command in `src/setup.ts:94` to `${nexusBin} context --hook --semantic`.
- Important: `hasHookCommand` (`src/setup.ts:27`) dedupes by exact command string. Adding the new command would leave the old `context --hook` entry in place and both would run. Add a migration step in `injectClaudeHooks`: remove any existing hook entry whose command matches `context --hook` (with or without flags) for the nexus binary before inserting the new one. Same treatment protects future command changes.
- Test: run `nexus init` against a settings.json containing the old entry, assert exactly one nexus UserPromptSubmit hook remains.

### Commit 4: `docs: correct hook timeout claim and document the semantic injection path`

- `docs/architecture.md` (~line 27) and `docs/memory-management.md` (~line 85) claim a 2s hook timeout as the reason semantic search is excluded. Replace with the verified numbers (check current Claude Code hooks docs at code.claude.com/docs/en/hooks; as of this writing: 30s default timeout, 10,000 character output cap) and describe the new injection flow: keyword pool, semantic pool, high-weight always-on pool, dedup, confidence gate.

### Phase 1 acceptance criteria

- `nexus context --hook --semantic` end-to-end under 1.5s p95 on a warm disk cache (verify via `~/.nexus/metrics.jsonl` after a day of use).
- Injected block stays well under 10,000 characters.
- Old hook entries migrated cleanly by `nexus init`.

### Phase 1 kill criterion

If cold-load makes p95 exceed ~2s and it is user-noticeable, revert commit 3 only (setup change), keep commits 1, 2, 4, and open a follow-up phase for a warm embed daemon. The measurement and ranking work stays valuable either way.

---

## Phase 2: Extract cost reduction

Goal: extraction runs on Haiku with a proper system/user prompt split, shared SDK plumbing, and visible per-run cost.

Key files: `src/extract.ts`, `src/reflect.ts`, new `src/llm.ts`.

### Commit 1: `refactor(llm): shared Anthropic call helper`

- New `src/llm.ts` exporting something like `callClaude(opts: { model: string; system?: string; prompt: string; maxTokens?: number }): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number } } | null>`.
- Move the duplicated `callClaude` from `src/extract.ts:195-210` and `src/reflect.ts:46-61` into it. Return usage from `response.usage`.
- Also fix the stale error message in `src/reflect.ts:96-99`: it still says "Claude CLI call failed. Is `claude` installed..." from before the SDK migration. It should reference `ANTHROPIC_API_KEY` and the SDK.
- No model or prompt changes in this commit. Pure refactor plus message fix.

### Commit 2: `feat(extract): split static rules into a system prompt`

- In `buildExtractionPrompt` (`src/extract.ts:131-193`), the taxonomy, confidence scale, rules, and JSON schema are static; the existing-memories list and conversation are dynamic. Move the static block to a `system` parameter, keep dynamic content in the user message with the conversation last.
- Add `cache_control: { type: 'ephemeral' }` on the system block. Note: this may be a no-op today because the static block is likely below the minimum cacheable prefix (2048 tokens on Haiku 4.5). That is fine; the structural split is correct regardless and commit 4 will show whether cache reads ever hit.

### Commit 3: `feat(extract): default to claude-haiku-4-5 with config override`

- Default model `claude-haiku-4-5`. Read override from `NEXUS_EXTRACT_MODEL` env var, falling back to a `extractModel` field in `~/.nexus/config.json`, falling back to the default.
- Apply the same override plumbing to reflect (`NEXUS_REFLECT_MODEL` / `reflectModel`), defaulting reflect to `claude-sonnet-4-6` (consolidation judgment is harder than extraction; keep sonnet there for now).
- After landing, spot-check quality: run `nexus extract` against a few recent real transcripts (state file at `~/.nexus/extract-state.json` can be reset to re-run) and compare extracted memories against what sonnet produced. If haiku demonstrably misses explicit corrections or invents memories, flip the default back and note it here.

### Commit 4: `feat(extract): log token usage per run`

- Write `inputTokens`, `outputTokens`, `cacheReadTokens`, and model to `~/.nexus/extract.log` on every run, and append a structured record to a new `~/.nexus/extract-metrics.jsonl` (same rolling-cap pattern as `src/metrics.ts`, cap 1,000).
- This is the data that validates the haiku decision and the caching question.

### Phase 2 acceptance criteria

- Extraction quality spot-check passes (no missed explicit corrections across 5 real transcripts).
- Per-run cost visible in logs; expected order of magnitude: a few hundred output tokens on haiku pricing, roughly 1/10 of the sonnet baseline.
- `pnpm lint` and `pnpm test` green; extract and reflect share one SDK helper.

### Phase 2 kill criterion

If haiku extraction quality is clearly worse on the spot-check, keep commits 1, 2, 4 (refactor, prompt split, logging all stand alone) and revert only the default-model change in commit 3.

---

## Phase 3: Reflect bounding

Goal: `nexus reflect` scales past small vaults without producing an unbounded prompt or silently truncated output.

Key files: `src/reflect.ts`, `src/llm.ts` (from Phase 2).

### Commit 1: `feat(reflect): batch memories by token budget`

- In `reflect()` (`src/reflect.ts:73`), instead of one `buildReflectPrompt(memories)` call over everything:
  - Group memories by type (redundancy lives mostly within a type).
  - Pack groups into batches with an estimated budget of ~30k tokens per prompt (estimate at `content.length / 4`, matching the convention in `src/cli/index.ts:437`). A type larger than the budget splits into multiple batches, sorted by tags then created date so near-duplicates stay adjacent.
  - One Claude call per batch; concatenate the resulting merge/deletion/update plans before the confirmation prompt, so the user still reviews one unified plan.
- Log batch count and per-batch memory count so a run is inspectable.

### Commit 2: `feat(reflect): detect truncated responses`

- The helper from Phase 2 should surface `stop_reason`. If a batch response ends with `stop_reason === 'max_tokens'`, discard that batch's plan and warn (do not apply a half-parsed plan), suggesting a re-run with `--type` to narrow scope.
- Raise `max_tokens` for reflect to 8192.

### Commit 3: `test(reflect): batching and plan merge unit tests`

- Pure-function tests for the batch packer (budget respected, type grouping, oversize type splits) and plan concatenation (ids preserved, no cross-batch id collisions).

### Commit 4: `docs: reflect batching behavior`

- Update `docs/cli.md` and `docs/memory-management.md`: batching model, budget, truncation behavior, guidance to use `--type` for focused consolidation.

### Phase 3 acceptance criteria

- `nexus reflect --dry-run` on the real vault completes with multiple batches and a coherent unified plan.
- A synthetic 500-memory vault (script or test fixture) reflects without any single prompt exceeding the budget.

---

## Phase 4: Memory ownership and docs cleanup

Goal: one system owns memory extraction, and the decision is recorded where future sessions will see it.

### Commit 1: `docs: record memory ownership decision`

- Add a short decision record to `docs/plans/` (or a `docs/decisions/` file if preferred): Nexus owns durable-fact extraction and context injection; TOK's memory extraction is disabled via `tok memory extraction false` (keeps TOK inject off the extraction path; run `tok memory status` to confirm). Include the date and the reasoning from the decision table at the top of this plan.
- Note the operational step is manual (TOK config lives outside this repo). List it in the doc as a checklist item and check it off when done.

### Commit 2: `feat(init): warn when a competing memory extractor is detected`

- In `nexus init` (`src/setup.ts` / `src/cli/index.ts` init command), best-effort check: if `tok` is on PATH and `tok memory status` reports extraction enabled, print a one-line warning recommending `tok memory extraction false`. Never fail init on this; wrap in try/catch, skip silently if `tok` is absent.

### Phase 4 acceptance criteria

- Decision recorded in-repo; `tok memory status` shows extraction disabled on this machine; `nexus init` warns correctly when it is re-enabled.

---

## Explicitly out of scope (candidate future phases)

- Warm embed daemon for sub-100ms semantic injection (only if Phase 1 metrics justify it).
- Injection quality feedback loop: correlating injected memory ids (`~/.nexus/metrics.jsonl`) with `feedback_memory` outcomes to measure whether injected memories actually help.
- Semantic search in `search_memories` MCP tool as a hybrid ranker.
- Batching extract calls across rapid consecutive Stop events (debounce window).
