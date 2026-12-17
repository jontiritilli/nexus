# Paraphrase harness

Measures whether paraphrased questions still reach the candidate pool as the vault grows. It
exercises `gatherCandidates` in selector mode (`relaxed: true`) with the real MiniLM model cached
in `~/.nexus/models`. No selector, no provider calls, no network. Each scale gets a throwaway
`HOME` and vault, and nothing outside the temp directory is touched.

## Run

```
pnpm build
pnpm harness:paraphrase                                          # scales 50, 200, 500
node scripts/paraphrase-harness/run.mjs --scale 200              # one scale
node scripts/paraphrase-harness/run.mjs --compare scripts/paraphrase-harness/baseline.json
node scripts/paraphrase-harness/run.mjs --write-baseline
```

Exit code is 1 on a hard failure. Exit code 2 means dist or the model cache is missing.

## Fixtures

`dataset.mjs` holds the 50 fictional memories and 30 queries (narrow, broad, paraphrase,
irrelevant, mixed) from the N3 evaluation. `fixtures.mjs` pads the vault to 200 and 500 records
with deterministic fictional distractors. Some distractors sit near the paraphrase topics on
purpose (swimming, a cat allergy, a lunch break at the office) because real vaults have neighbors.

## Hard checks

- Rescue never offers more than 3 below-cutoff records for one query.
- With the rewrite, at least 5 of 7 paraphrase matches are offered at every scale, and no rescued offers appear.
- Without it (`--no-rewrite`), at least 5 of 7 at scale 50 and none arriving without rescue.
- With `--compare`, paraphrase hits at each scale do not fall below the baseline.

## Observations (not asserted)

Offered and rescued counts per query, confidential records offered outside the expected set, and
the semantic rank of every paraphrase match. Rank is the number that sizes the rescue window.

## Rewrite replay

`expansions.json` holds one recorded model rewrite per fixture query, with token usage and latency.
The harness replays it offline so every scale sees identical restatements. Regenerate it only when
the rewrite prompt changes: `node scripts/paraphrase-harness/expansions.mjs` makes 30 small provider
calls. `--no-rewrite` shows rescue slots alone.

## Current reading

Rescue slots alone offer 5/7 paraphrase matches at 50 records and 2/7 at 200 and 500. With the
recorded rewrite, 6/7 at every scale. See `docs/plans/local-first-enhancements.md#candidate-coverage`.
