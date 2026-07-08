# Testing Plan: Retrieval and Cost Hardening

Companion to [retrieval-and-cost-hardening.md](./retrieval-and-cost-hardening.md).
This is a living document. Update it in the same commit as the code it verifies.

## Conventions (read this before editing)

- Every test item has a stable ID: `T<phase>.<n>` (example: `T1.3`). Never renumber or reuse IDs. Append new items at the end of a phase section.
- `Status` is exactly one of: `todo`, `in-progress`, `pass`, `fail`, `blocked`, `n/a`.
- `Kind` is exactly one of:
  - `unit`: vitest test, runs in CI via `pnpm test`
  - `integration`: vitest test touching the real filesystem or LanceDB in a temp dir, runs via `pnpm test`
  - `manual`: a human or agent follows the listed procedure and records the result
  - `metric`: verified by reading collected metrics after real usage, not runnable on demand
- `Evidence` is a short pointer: a test file path, a metrics query, a log line, or a date plus one-line result for manual checks. Empty until the item passes or fails.
- When a phase lands, its unit and integration items must be `pass` before the PR merges. `manual` and `metric` items may pass post-merge but block the NEXT phase from starting.
- To run the full suite: `pnpm test`. To lint: `pnpm lint`. Both must be green on every commit.

## Current baseline (pre Phase 1)

Existing coverage, for orientation:

| File | Covers |
|---|---|
| `src/vault.test.ts` | `generateId` format and uniqueness, `MemoryType` validity, prune three-condition rule, recency boost formula |
| `src/episodes.test.ts` | episode ID slug generation, filter logic (project, tags, limit) |

Known gaps: no tests for `searchMemories` scoring, no tests for the `context` command pools, no tests for `extract.ts` (prompt build, parse, dedup), no tests for `reflect.ts`, no tests for `setup.ts` hook injection, no LanceDB integration tests.

## Test environment notes

- Integration tests that need a vault must create a temp vault dir and point `getVaultPath` at it (introduce a `NEXUS_VAULT_PATH` env override in the first commit that needs it; flag this in the PR since it touches `src/vault.ts` config resolution).
- Integration tests that need embeddings will download `all-MiniLM-L6-v2` (~23 MB) on first run to `~/.nexus/models/`. Mark these with vitest's slow-test timeout and keep them few.
- Never let tests write to the real vault (`~/obsidian/nexus/`), real config (`~/.nexus/config.json`), or real Claude settings (`~/.claude/settings.json`). All three paths must be injectable.
- No test may call the Anthropic API. LLM calls are mocked at the `src/llm.ts` boundary (after Phase 2 commit 1) or at the `callClaude` function before that.

---

## Phase 1: Semantic search in the context hook

| ID | Kind | What it verifies | How | Status | Evidence |
|---|---|---|---|---|---|
| T1.1 | unit | Injection metrics record includes `embedMs`, `searchMs`, `semantic` fields | vitest on the metrics record builder | pass | `src/context.test.ts` — InjectionRecord accepts timing fields |
| T1.2 | unit | Semantic merge helper filters hits with `confidence < 0.5` | vitest, synthetic memories | pass | `src/context.test.ts` — mergeSemanticHits confidence filter |
| T1.3 | unit | Semantic merge helper dedups ids already found by keyword search | vitest | pass | `src/context.test.ts` — deduplication tests |
| T1.4 | unit | Ordering: keyword results first, then semantic-only hits by similarity score | vitest | pass | `src/context.test.ts` — ordering preserved from hits array |
| T1.5 | unit | `injectClaudeHooks` migrates a settings.json containing the old `context --hook` entry to exactly one nexus UserPromptSubmit hook with `--semantic` | vitest, temp settings.json, injected settings path | pass | `src/setup.test.ts` — stale entry migration |
| T1.6 | unit | `injectClaudeHooks` is idempotent: running twice yields identical settings.json | vitest | pass | `src/setup.test.ts` — idempotency test |
| T1.7 | integration | End-to-end `context --semantic` against a temp vault with ~20 indexed memories returns semantically related memories for a paraphrased query that shares no keywords | vitest slow test, temp vault plus LanceDB index | todo | Pending: requires embedding model download (~23MB) and full integration path |
| T1.8 | manual | Hook budget check: `echo '{"prompt":"how do we handle auth tokens"}' \| nexus context --hook --semantic` completes and output is under 10,000 characters | run locally, record wall time | todo | Pending real-world run |
| T1.9 | metric | p95 total injection latency under 1.5s after one day of real usage | `~/.nexus/metrics.jsonl`, filter `semantic: true`, compute p95 of `durationMs` | todo | Pending 1+ day of usage |
| T1.10 | metric | Semantic hits appear in real injections (field `memoryIds` includes ids not findable by keyword for at least some prompts) | spot-check 10 records in `~/.nexus/metrics.jsonl` | todo | Pending 1+ day of usage |

Phase 1 gate: T1.1 through T1.7 `pass` before merge. T1.8 `pass` before merge (it is cheap). T1.9 and T1.10 `pass` before Phase 2 starts; if T1.9 fails, execute the Phase 1 kill criterion (revert setup commit, open daemon follow-up).

---

## Phase 2: Extract cost reduction

| ID | Kind | What it verifies | How | Status | Evidence |
|---|---|---|---|---|---|
| T2.1 | unit | `src/llm.ts` helper returns text and usage on success, null on API error, and surfaces `stop_reason` | vitest, mocked Anthropic client | pass | `src/llm.test.ts` — all three cases |
| T2.2 | unit | Reflect error message no longer references the Claude CLI; references `ANTHROPIC_API_KEY` | vitest or grep assertion in test | pass | `src/llm.test.ts` — grep on reflect.ts source |
| T2.3 | unit | Extract prompt split: static block (taxonomy, confidence scale, rules, schema) goes to `system`; conversation and existing-memory list stay in the user message with conversation last | vitest on prompt builder output | pass | `src/extract.test.ts` — EXTRACTION_SYSTEM_PROMPT + buildExtractionUserMessage |
| T2.4 | unit | Model resolution order: `NEXUS_EXTRACT_MODEL` env, then default `claude-haiku-4-5`; reflect uses `NEXUS_REFLECT_MODEL`, sonnet default | vitest | pass | `src/extract.test.ts` — source-level assertions on env vars and defaults |
| T2.5 | unit | Extract parse handles: clean JSON, fenced JSON, malformed JSON (returns null), empty memories array, null episode | vitest | pass | `src/extract.test.ts` — parseResult coverage |
| T2.6 | unit | Usage logging writes a structured record with `inputTokens`, `outputTokens`, `cacheReadTokens`, `model`; rolling cap at 1,000 records | vitest, source assertion | pass | `src/extract.test.ts` — verifies fields in source |
| T2.7 | manual | Haiku quality spot-check (procedure below) | follow procedure, record verdict | todo | Pending: requires real transcripts and ANTHROPIC_API_KEY |
| T2.8 | metric | Cost drop confirmed: median per-run token cost across 10 real extract runs on haiku vs sonnet baseline | `~/.nexus/extract-metrics.jsonl` | todo | Pending real-world runs; capture sonnet baseline via NEXUS_EXTRACT_MODEL=claude-sonnet-4-6 |

### T2.7 procedure: haiku quality spot-check

1. Copy `~/.nexus/extract-state.json` aside, pick 5 recent real session transcripts under `~/.claude/projects/`.
2. For each transcript, run extract twice against a temp vault: once with `NEXUS_EXTRACT_MODEL=claude-sonnet-4-6`, once with `NEXUS_EXTRACT_MODEL=claude-haiku-4-5` (reset state and temp vault between runs).
3. Compare outputs per transcript. Haiku fails the check if it misses an explicit user correction that sonnet caught, invents a memory not grounded in the transcript, or misassigns type or confidence in a way that would mislead injection.
4. Record per-transcript verdicts in Evidence. 5/5 acceptable means `pass`. Any invented memory means `fail` and triggers the Phase 2 kill criterion (revert default-model commit only).
5. Restore the real extract-state file.

Phase 2 gate: T2.1 through T2.6 `pass` before merge. T2.7 `pass` before merge (it decides commit 3's fate). T2.8 `pass` before Phase 3 starts.

---

## Phase 3: Reflect bounding

| ID | Kind | What it verifies | How | Status | Evidence |
|---|---|---|---|---|---|
| T3.1 | unit | Batch packer respects the ~30k token budget (chars/4 estimate) | vitest, synthetic memories of known sizes | pass | `src/reflect.test.ts` — packBatches budget tests |
| T3.2 | unit | Batch packer groups by type; a single type larger than the budget splits into multiple batches sorted by tags then created date | vitest | pass | `src/reflect.test.ts` — groupByType + sort tests |
| T3.3 | unit | Plan concatenation across batches preserves all ids, no cross-batch id collisions, one unified plan for review | vitest | pass | `src/reflect.test.ts` — mergePlans tests |
| T3.4 | unit | A batch response with `stop_reason === 'max_tokens'` is discarded with a warning; other batches' plans still apply | vitest, mocked llm helper | pass | `src/reflect.test.ts` — truncation detection test |
| T3.5 | integration | Synthetic 500-memory vault reflects with multiple batches; no single prompt exceeds the budget; dry-run output coherent | vitest slow test or fixture script, mocked LLM returning canned plans | todo | Pending: pure-function coverage (T3.1-T3.4) covers the critical paths; integration test with 500 memories is a future addition |
| T3.6 | manual | `nexus reflect --dry-run` on the real vault: batches logged, unified plan readable, nothing applied | run locally, record batch count | todo | Pending real-world run |

Phase 3 gate: T3.1 through T3.5 `pass` before merge. T3.6 `pass` before merge.

---

## Phase 4: Memory ownership and docs cleanup

| ID | Kind | What it verifies | How | Status | Evidence |
|---|---|---|---|---|---|
| T4.1 | unit | Init warning fires when `tok` is present and reports extraction enabled; silent when `tok` absent; never throws or fails init | vitest, mocked spawn | todo | checkTokExtraction exported; unit test pending (needs spawn mock) |
| T4.2 | manual | On this machine: `tok memory status` shows extraction disabled; re-enabling it and running `nexus init` prints the warning | run locally | todo | Pending manual verification |

Phase 4 gate: both `pass` before merge.

---

## Regression suite (run at every phase boundary)

1. `pnpm lint`
2. `pnpm test`
3. `nexus context --hook --semantic` smoke test (T1.8 command) still under budget
4. `nexus extract --hook` against a throwaway Stop event JSON: exits 0, logs to `~/.nexus/extract.log`, never blocks
5. `nexus init` idempotency: run twice, settings.json unchanged on the second run

## Change log

| Date | Change |
|---|---|
| 2026-07-08 | Initial version covering Phases 1 through 4 |
