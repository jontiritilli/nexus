# CLI Reference

Use `nexus --help` to list commands and `nexus <command> --help` for options.
Replace placeholders such as `<id>` with values from your vault.

## Setup

```sh
nexus init                      # initialize the vault and install Claude Code hooks
nexus init --vault ~/notes      # configure a custom vault
nexus config                    # print the current configuration
nexus --mcp                     # serve MCP requests on stdin and stdout
```

See [installation](installation.md) for hook wiring and [MCP tools](mcp-tools.md)
for client operations. Nexus contributors can opt into automatic rebuilds on
checkout and merge by running `pnpm setup:hooks` in the Nexus repository.
The script checks the repository and reports conflicting Git hook paths.

## Build identity

```sh
nexus --version
# 1.1.0-rc.3+g70cf945a683d
```

`package.json` is the release-version source. Each production build also
captures its Git or CI revision in an ignored `dist/build-info.json`. A build
made from uncommitted changes ends in `.dirty`. The same identity appears in
the CLI banner, `nexus status`, MCP server metadata, and audit plans.

## Add

```sh
nexus add "Prefer vitest over jest" --type preference
nexus add "Use integration tests, not mocks" --type pattern --weight 0.9
nexus add "Auth rewrite is driven by compliance req" --type context \
  --tier project --project riskonnect-heatmaps
```

| Options | Meaning |
|---|---|
| `-t, --type` | `preference` (default), `pattern`, `context`, `style`, or `decision` |
| `--tier`, `--project` | Default `global`. For `project` tier supply the project name. |
| `--title`, `--summary`, `--tags` | Display title, short retrieval summary, and comma-separated tags |
| `--weight`, `--confidence` | Numbers from 0 to 1. Defaults are 0.5 and 1. Invalid values fail before writing. |
| `--sensitivity`, `--injection-policy` | [Classification and visibility defaults](privacy.md#who-can-read-a-memory). Policy is `automatic` or `on_request`. `never` is retired and rejected. |
| `--observed-at`, `--valid-from`, `--expires-at` | Timestamp strings for observation and validity |
| `--evidence` | Comma-separated evidence references |

## Search

`search` starts with keyword matches and attempts a semantic pass. Vector
matches carry a `[vector]` label. If semantic search fails, keyword results
are still available. Both `search` and `similar` accept `-t, --type`, `--tier`,
`--project`, `-n, --limit` (default 5), and `-v, --verbose`.

```sh
nexus search "testing strategy"
nexus search "auth" --tier project --project riskonnect-heatmaps
nexus search "style" --type preference -v    # verbose: full content
nexus search "commits" --why                 # show score breakdown
```

## Semantic similarity

```sh
nexus index                    # build/refresh embedding index
nexus index --force            # re-embed everything from scratch
nexus similar "short answers"
nexus similar "database patterns" --type pattern -n 3
```

The embedding model (`all-MiniLM-L6-v2`) downloads from Hugging Face on
first use and is cached at `~/.nexus/models/`. Embedding inference runs locally
without an API key. A filtered query with zero vector hits can also print the
missing-index message. Try a known match without filters before rebuilding.

## List, get, edit, and delete

```sh
nexus list
nexus list --type preference --tier global
nexus list --project nexus --tags testing,build --verbose
nexus list --all                     # include inactive memories
nexus get <id>                       # show the complete memory
nexus edit <id>                      # open the Markdown file in $EDITOR, $VISUAL, or vi
nexus delete <id>                    # remove the memory
```

## Move and supersede

```sh
nexus move <id> --type decision
nexus move <id> --tier project --project nexus --canonical-project nexus
nexus move <id> --tier global
nexus supersede <predecessor> <successor> --evidence <refs> --session-id <session>
```

`move` keeps the memory ID. `supersede` requires two existing records in the
same scope and an active successor. Optional evidence references are
comma-separated. The session ID is also optional.

## Context injection

```sh
nexus context "testing strategy"
nexus context "testing strategy" --semantic --project nexus --budget 900
nexus inspect-injection "testing strategy" --semantic --project nexus --budget 900
nexus context --hook --semantic      # UserPromptSubmit event on stdin
nexus context --hook --no-dedupe     # ignore earlier deliveries for this session
nexus session-start                  # SessionStart event on stdin
```

Both query commands accept `--project`, `--semantic`, `-n, --limit` (default 5),
and `--budget` (default 2,200 estimated tokens, configurable via
`NEXUS_CONTEXT_BUDGET`). In local mode the limit bounds keyword candidates and influences
how many vector candidates Nexus retrieves. The final number of semantic
matches can exceed that limit. [Model selection](memory-management.md#optional-model-selection)
and `--simulate` use the greater of 20 and `--limit` as a combined candidate cap.

`context` records accesses for delivered memories, including manual calls.
Hook events with a session ID enable deduplication by revision: a memory is
resent once after an in-place correction, and once when a summary upgrades to
full text. Replacements are marked. See
[once per session](memory-management.md#once-per-session). `session-start` resets
that record after a clear or compaction, allowing the next prompt to resend
context. `inspect-injection` shows matches, exclusions, and token estimates
without recording delivery. Its preview skips session deduplication and the
partial citation warning, so a real hook can fit different text.

## Core cards

```sh
nexus card show
nexus card seed --project nexus          # preview suggested directives
nexus card seed --project nexus --write  # save a draft
nexus card show --project nexus         # inspect its path and contents
nexus card approve --project nexus      # activate the reviewed card
```

Omit `--project` to work with the global card. Seeding can replace a draft.
Edit an active card directly. See [core cards](memory-management.md#core-card).

## Feedback

```sh
nexus feedback <id> helpful   # weight +0.05 (max 1.0)
nexus feedback <id> wrong     # lower trust; active → contested
nexus feedback <id> stale     # lower trust; active/contested → archived
```

## Retroactive audit and migration

The audit workflow separates analysis, review, application, and rollback.
`analyze` writes a plan and leaves source memories intact.

See [Audit and Repair](audit-and-repair.md) for the detector reference, how to
interpret a finding, and the manual repair playbook.

```sh
nexus audit analyze                              # semantic + deterministic checks; plan saved in the vault's _migrations/plans
nexus audit analyze --threshold 0.9              # similarity threshold, default 0.88
nexus audit analyze --no-semantic                # fast local structural checks only
nexus audit analyze --llm --out ./audit.json     # add Claude review-only suggestions
nexus audit verify --top-k 10 --episodes 100     # check recall from linked episodes
nexus audit plan ./audit.json                    # list findings and decision states
nexus audit plan ./audit.json --pending          # unresolved findings only
nexus audit plan                                 # no path: list plans and choose one (also review, apply)
nexus audit apply --all                          # no path: include applied and empty plans in the list
nexus audit review                               # step through a fresh plan, one finding at a time
nexus audit review ./audit.json                  # step through an existing plan
nexus audit review ./audit.json --approve <id>   # approve selected actions
nexus audit review ./audit.json --reject <id>    # reject selected actions
nexus audit review ./audit.json --approve-safe   # deterministic low-risk actions only
nexus audit apply ./audit.json --dry-run         # validate with zero writes
nexus audit apply ./audit.json                   # snapshot, journal, apply, re-index
nexus audit apply ./audit.json --actions <a,b>   # approved subset only
nexus audit rollback <apply-report-path>         # restore the verified snapshot
nexus audit clean --dry-run                      # list plans older than 7d that would be deleted
nexus audit clean --older-than 12h               # delete old plans (never reports, journals, snapshots)
nexus audit run                                  # preview a bulk safe update
nexus audit run --rehearse --apply               # bulk update a temporary vault copy
nexus audit run --apply                          # repeat analyze/approve-safe/apply
nexus audit run --apply --max-passes 2 --no-semantic
```

`audit run --apply` stops when no eligible action remains or the pass limit
is reached (default 5). Use `--types` to restrict automatic approval to
comma-separated action types, `--threshold` to adjust semantic matching, and
`--keep-rehearsal` to retain a rehearsal copy. See
[bulk updates](audit-and-repair.md#bulk-updates-audit-run).

Comma-separate multiple IDs for `--approve`, `--reject`, or `--actions`.
Reviewing a plan updates its integrity hash. Applying requires that exact plan,
an unchanged vault fingerprint, and at least one approved mechanical action.
Manual/model-assisted findings remain review-only and cannot be applied by the
engine. A successful apply report also includes the same historical-episode
retrieval check exposed by `audit verify`.

Audit artifacts live under `{vault}/_migrations/`.

- `snapshots/<plan-hash>/` stores original memory Markdown and provenance.
- `journals/<plan-hash>.json` records resumable per-action checkpoints.
- `reports/<plan-hash>.json` captures the final state and rollback guard.

If apply stops midway, run the same command with the same plan to resume. A
second run after completion is a no-op. Rollback fails closed if memories,
provenance, the report, or the snapshot changed after apply.

Semantic analysis uses the local embedding model. `--llm` is opt-in and sends
bounded content to the configured Claude model only after a local privacy
preflight. Memories already marked non-automatic/non-normal, plus records with
locally detected credential-like content, are excluded from that request.

## Extraction

```sh
nexus extract --hook                    # Stop event on stdin
nexus extract --transcript ./session.jsonl --session-id example --cwd ./project
```

Extraction uses Claude to evaluate transcript turns and can write memories,
feedback, and episodes. Stop events provide `transcript_path`, `session_id`,
and `cwd`. With only a session ID, Nexus attempts to locate a Codex rollout.
See [privacy and visibility](privacy.md) before processing a transcript.

## Episodes

Episodes are temporal snapshots of work sessions. They live at `episodes/YYYY-MM/ep-id.md` and are not subject to decay.

```sh
nexus episode add "Implemented LanceDB vector store" \
  --title "Nexus Phase 2 impl" \
  --project nexus \
  --tags "implementation,vectors"

nexus episode list                    # recent episodes, newest first
nexus episode list --project nexus    # filter by project
nexus episode list --month 2026-06    # filter to a month
nexus episode list --tags build -n 3 --verbose
nexus episode list --hook             # SessionStart JSON on stdin and hook output on stdout
nexus episode get <id>
```

Use `--memories` on `episode add` to attach comma-separated memory IDs.
The default list limit is 10. `--hook` includes global and matching project
episodes with their full summaries.

## Auth

```sh
nexus auth status                     # active source and masked credential
nexus auth status --verify            # send a small API test request
nexus auth login                      # store a Claude subscription token
nexus auth logout                     # remove the stored token
```

Nexus tries `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, Claude Code's
`apiKeyHelper`, then `~/.nexus/auth.json`, in that order. Plain `status`
can invoke the helper. It exits with code 1 when no credential resolves.
`logout` removes the stored token only.

Interactive login runs `claude setup-token`. For unattended use,
`ANTHROPIC_AUTH_TOKEN` avoids putting a token in process arguments or
shell history as `nexus auth login --token <token>` would.
See [authentication](installation.md#authenticate) for gateway setup and troubleshooting.

## Dreaming

```sh
nexus dream status                    # show when the next run is due
nexus dream log -n 5                  # inspect recent runs
nexus dream --if-due --background     # SessionStart hook
nexus dream                           # apply low-risk repairs immediately
```

A manual run bypasses the scheduling gates. `--background` detaches a due run
when paired with `--if-due`. `--trigger` records `manual` or `schedule`.
See [dreaming](dreaming.md) for gates, review plans, and rollback.

## Maintenance

```sh
nexus status                          # memory counts by tier/project
nexus status --stale-details          # explain retention/stale handling for every memory
nexus metrics                         # injection token overhead stats (turns, avg tokens, sparkline)
nexus metrics --json                  # machine-readable output
nexus decay                           # apply time-based weight decay (normally run by Stop hook)
nexus decay --dry-run                 # preview without writing
nexus prune                           # delete eligible records and report conflicts
nexus prune --dry-run
nexus prune --max-age 60              # custom age threshold in days (default: 90)
nexus reflect                         # consolidate via Claude, no prompt: merge duplicates, contest outdated
nexus reflect --dry-run               # preview the plan without applying changes
nexus reflect --type preference       # reflect on one type only (reduces batch count)
nexus reflect --verbose               # print raw Claude responses per batch
nexus export ./backup                 # export all memories + episodes
nexus import ./backup                 # import from export (skip conflicts)
nexus import ./backup --merge         # overwrite on conflict
nexus import ./backup --dry-run
nexus migrate --dry-run               # preview legacy file migration and repairs
nexus migrate                         # apply migration and repairs
nexus history <id> --diff -n 3        # requires a Git-tracked vault, default limit 10
```

`nexus status` also reports extraction backlog, current stale-candidate counts,
the last prune run, and the latest verified audit-apply report. Use
`--stale-details` to see why each memory is retained or considered stale.

`prune` permanently deletes eligible records. See [prune rules](memory-management.md#6-prune-floor)
and [audit and repair](audit-and-repair.md) for a snapshot-based alternative.

`export` copies memory and episode Markdown and creates `_manifest.json`.
Archive the vault separately if you need cards, provenance, and audit history.
After an import, run `nexus index --force` to rebuild search metadata.

The index is a disposable cache. Current builds create one or more deterministic
chunk vectors per memory so facts near the end of a long body remain searchable.
Run `nexus index --force` after upgrading to rebuild an older single-vector
index with lifecycle, temporal, injection-policy, and canonical-project metadata.

## Provenance

Nexus logs changes in `{vault}/_provenance/events.jsonl`, including creation,
edits, moves, feedback, supersession, and deletion. To add synthetic creation
events for older records, preview the backfill and then run it once. The
backfill skips records that already have events.

```sh
nexus provenance backfill --dry-run
nexus provenance backfill
```

Open the Provenance section in a memory's detail panel in `nexus viz` to
inspect its timeline.

## Visualizer

```sh
nexus viz                             # dashboard at http://localhost:7842
nexus viz --port 4000                 # custom port
nexus viz --threshold 0.65            # similarity threshold (default 0.72)
```

The dashboard shows a similarity graph, a semantic map, a sortable memory
table, KPIs, and episodes. Node size combines mean pairwise similarity and
access count. Supersession links remain visible independently of the
similarity threshold. Run `nexus index` for vector-based edges and the map.
The map requires at least three memories with vectors.

Edit a memory in its detail panel or mark several for deletion and confirm
the queue. These operations change the live vault. Refresh reloads data
from disk. See [dashboard visibility](privacy.md#local-files-and-network-access).

The server binds to `127.0.0.1` and checks the `Host` header against
`localhost:<port>` and `127.0.0.1:<port>`.

| Endpoint | Response or action |
|---|---|
| `GET /` | Dashboard HTML |
| `GET /api/data` | Recompute the graph from the live vault |
| `GET /api/metrics` | Injection metrics from `~/.nexus/metrics.jsonl` |
| `GET /api/episodes` | Episodes sorted newest first |
| `GET /api/provenance/:id` | Event history for the selected memory |
| `PATCH /api/memories/:id` | Edit content, tags, weight, or confidence |
| `DELETE /api/memories/:id` | Delete the memory |
