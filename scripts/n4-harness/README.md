# N4 functional harness

This harness exercises the compiled CLI and MCP server over standard input and output. Each scenario creates a disposable vault of 14 synthetic records and uses deterministic local embeddings. The runner removes the fixture after the scenario.

## Run from the repository root

```sh
pnpm build
pnpm harness:n4
```

Compare response sizes, estimated tokens, body markers, and returned IDs with the pre-N4 baseline.

```sh
node scripts/n4-harness/run.mjs --compare scripts/n4-harness/baseline.json
```

To debug one scenario, supply its exact name. Use `--out` to choose a JSON report path. The default is `nexus-n4-report.json` in the system temporary directory.

```sh
node scripts/n4-harness/run.mjs --only migration-rollback --out ./n4-report.json
```

## Read the results

For a full acceptance run, expect 11 passes, zero failures, and zero skips. Hard failures produce exit code 1. Review the counts as well, since a skipped scenario or a soft check marked `note` can still return exit code 0.

| Area | What the scenarios verify |
|---|---|
| Personal recall | A personal fact can be saved and retrieved without another prompt. |
| Compact search | Keyword and semantic title lookups retain the role summary. Explicit `include_content` restores bodies. A benefits comparison fetches the two selected plans via `get_memory`. |
| Legacy policy | All five `never` records read as `on_request` before migration. The preview, reviewed apply, repeat, and rollback run against the synthetic vault. |
| Index and logs | A rebuilt index agrees with visible Markdown records. Synthetic body markers stay out of diagnostic streams and files. |

The [baseline](baseline.json) records build `cae9cc887a57` and the fixture hash. Compare matching fixture hashes only. The markers exist solely in the bodies, so a zero marker count still allows unrelated summaries. Read [the N4 work plan](../../docs/plans/n4-work-plan.md#delivery-and-verification) for measured results.
