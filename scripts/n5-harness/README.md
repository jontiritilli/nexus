# N5 functional harness

Checks "resend corrected facts once": inside one host session the context hook sends an edited
record once with a marker, upgrades a summary-only delivery to full text once, and stays silent
otherwise. It drives the built CLI (`dist/index.js`) as real processes: `context --hook` with stdin
JSON (`prompt`, `session_id`) and `session-start`. Every scenario gets a throwaway `HOME`, its own
`NEXUS_SESSION_DIR`, and a synthetic vault. Keyword ranking only, selector off, no network, no model
downloads, no real credentials.

## Run

```
pnpm build
pnpm harness:n5                                    # same as: node scripts/n5-harness/run.mjs
node scripts/n5-harness/run.mjs --only 2-          # scenarios whose name contains the text
node scripts/n5-harness/run.mjs --out report.json  # default: $TMPDIR/nexus-n5-report.json
node scripts/n5-harness/run.mjs --no-fail          # always exit 0
node scripts/n5-harness/baseline.mjs               # rewrite baseline.json (never fails)
```

Exit code is 1 if any scenario fails. `baseline.json` was captured on the unmodified (pre-N5) code.

## Reading the output

Each scenario prints PASS or FAIL, the delta against `baseline.json` (`baseline FAIL > now PASS`),
then one line per hook turn: `id:form[:marker]` for each record delivered, plus injected bytes.
Form is `full` or `summary`. Marker is `updated` (` (updated; replaces earlier text)`) or `upgraded`
(` (full text; replaces earlier summary)`). `nothing` means the hook printed nothing. Failed checks
follow with evidence. The last line totals injected bytes against the baseline.

Forms and markers are read from hook output only. Each record carries an opaque ref `(zqNNx)`, and the
full form is recognized by a phrase that appears only in the body. The state file is touched only by
scenarios 8 (seeded in the old `{memoryIds}` shape) and 9 and 10 (inspected). Ids are found by scanning
the whole JSON, so any state file shape works.

## Scenarios

| # | Name | Asserts |
|---|---|---|
| 1 | correction-once | Employer edited in place (same id): next turn resends it once with the updated marker and the new text only; the turn after sends nothing |
| 2 | summary-upgrade | Summary delivered under a tight budget; a bigger budget sends the full text once with the full-text marker; then nothing; a later tight budget does not downgrade or resend |
| 3 | summary-edit-refresh | Summary-delivered record whose summary is edited refreshes once with the updated marker, then nothing |
| 4 | metadata-touch | Rewriting `access_count` and `last_accessed` sends nothing |
| 5 | budget-omission | A record left out by a tight budget is not recorded and arrives when the budget allows |
| 6 | policy-withheld | Record edited and set to `injection_policy: on_request` after delivery is not injected, in the same or a fresh session |
| 7 | session-reset | `session-start` with `source: clear` makes the next turn resend, as a plain delivery with no replace marker |
| 8 | legacy-state | Old ID-only state file: each legacy id is sent once under the normal budget, then silence |
| 9 | concurrent-hooks | Eight simultaneous hooks on one session: state file valid JSON, no delivered id lost, only `race.json` left in the session dir (no lock or temp file), and a sequential second pass sends nothing |
| 10 | sensitive-sentinels | Healthcare and compensation sentinels (`on_request`) never appear in hook output across delivery, correction, upgrade and policy change; summary output has no body-only text; state files, logs and metrics hold no sentinel or body text |

## Fixtures

`fixtures.mjs` builds the vault: `role-title` (employer record, edited by the scenarios),
`title-history` (second title record for budget competition), `health-plan` and `comp-base`
(on_request sentinels that mention "job title" so a title query would match them), and eight topic
records for concurrency. Tight budgets: 120 tokens fits `role-title` only as a summary, 100 fits one
summary of the two title records. Change fixtures only together with a new baseline (the fixture hash
is printed, and a mismatch warns).
