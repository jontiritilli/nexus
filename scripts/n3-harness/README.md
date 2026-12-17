# N3 functional harness

Drives the built CLI (`dist/index.js`) the way a hook does: `context --hook` with stdin JSON
(`prompt`, `session_id`) and `inspect-injection`. Every scenario gets a throwaway `HOME` and a
synthetic vault of 27 fictional memories. No network, no model downloads (keyword-only, no
`--semantic`), no real credentials. Nothing outside the temp directory is touched.

## Run

```
pnpm build
pnpm harness:n3                                   # same as: node scripts/n3-harness/run.mjs
node scripts/n3-harness/run.mjs --mode local      # local ranking only (works today and after the selector merges)
node scripts/n3-harness/run.mjs --mode llm        # selector scenarios only
node scripts/n3-harness/run.mjs --out report.json # default: $TMPDIR/nexus-n3-report.json
node scripts/n3-harness/baseline.mjs              # rewrite baseline.json (local mode, with latency)
```

Exit code is 1 if any hard check fails. Known gaps and observations do not fail the run.

## Modes

- **local**: `NEXUS_CONTEXT_SELECTOR` unset. Must pass before and after the selector lands.
- **llm**: `NEXUS_CONTEXT_SELECTOR=llm`, `ANTHROPIC_API_KEY=test-key`, and `ANTHROPIC_BASE_URL`
  pointed at a local `node:http` server that mimics `POST /v1/messages` and returns a scripted
  `{"picks":[...]}` text block. Scenarios are skipped (not failed) until `dist/context-selector.js` exists.
  Env credentials win in `resolveAuth`, so no stored token or apiKeyHelper is read.

## Scenarios

Local:

| Scenario | Asserts |
|---|---|
| irrelevant-query | Exit 0, nothing injected |
| title-lookup | Only `role-title` injected, valid hook envelope, no fictional sensitive string, default-private control absent |
| title-with-incidental-term | `role-title` injected. Reports (does not assert) unrelated personal records pulled in by an incidental word |
| broad-request | Only broad-topic hits. Reports whether more than five came back |
| mixed-query | Each id emitted once, both topics present |
| tag-only-keyword | Tag-only matches returned, nothing unrelated |
| tight-budget | `--budget 300` and `120`: estimated tokens of the block within budget |
| session-repeat | Unchanged repeat sends nothing, stale text never resent, correction at most once, second client sees only the current employer. Known gap (N5): correction reaches the first client exactly once |
| inspection-read-only | Hash of the whole HOME tree (vault, sessions, selections log, metrics) and `access_count` unchanged by `inspect-injection`; inspect included ids equal delivered ids |
| replay-parity | If `--replay` exists and a selection log is written: replay exits 0, lists every delivered id, leaves state untouched. Otherwise skipped with a reason |

LLM (skipped until the selector exists): title lookup, title with incidental term (no sensitive
strings, no bodies sent to the provider), empty picks inject nothing, broad request returns more
than five from one source, mixed query with duplicate, unknown and ineligible picks emits each id
once, oversized picks fit `--budget 300`, and provider failures (HTTP 500, truncated JSON, non-JSON
text, hang past the 3 s timeout) fall back to local ranking.

## Comparing with the baseline

`baseline.json` holds today's local behavior: relevant ids returned, unrelated ids and sensitive
strings disclosed, response bytes, estimated injected tokens (`estimateTokens` from `dist/context.js`),
cold latency (first run on a fresh vault, 3 runs) and warm latency (3 repeat runs), plus the build
revision and fixture hash. Latency is end to end process time, including Node start.

```
pnpm build && node scripts/n3-harness/run.mjs --mode local --compare scripts/n3-harness/baseline.json
```

prints `base>now` per scenario. If the fixture hash differs, the numbers are not comparable. Change
`fixtures.mjs` only with a new baseline.
