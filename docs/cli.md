# CLI Reference

## Build identity

```sh
nexus --version
# 1.1.0-rc.3+g70cf945a683d
```

`package.json` is the release-version source. Each production build also
captures its Git or CI revision in an ignored `dist/build-info.json`; a build
made from uncommitted changes ends in `.dirty`. The same identity appears in
the CLI banner, `nexus status`, MCP server metadata, and audit plans.

## Add

```sh
nexus add "Prefer vitest over jest" --type preference
nexus add "Use integration tests, not mocks" --type pattern --weight 0.9
nexus add "Auth rewrite is driven by compliance req" --type context \
  --tier project --project riskonnect-heatmaps
```

Flags: `-t/--type`, `--tier global|project`, `--project <name>`, `--tags <a,b>`, `--title <slug>`, `--weight 0-1`, `--confidence 0-1`

`--weight` and `--confidence` reject non-numeric and out-of-range values at parse time — nothing is written and a clear error is printed instead of silently coercing to a default.

---

## Search

```sh
nexus search "testing strategy"
nexus search "auth" --tier project --project riskonnect-heatmaps
nexus search "style" --type preference -v    # verbose: full content
nexus search "commits" --why                 # show score breakdown
```

---

## Semantic similarity

```sh
nexus index                    # build/refresh embedding index
nexus index --force            # re-embed everything from scratch
nexus similar "short answers"
nexus similar "database patterns" --type pattern -n 3
```

The embedding model (`all-MiniLM-L6-v2`, ~23 MB) downloads from HuggingFace on first use and is cached at `~/.nexus/models/`. All inference runs locally — no API key required.

---

## List / get / edit / delete

```sh
nexus list
nexus list --type preference --tier global
nexus get pref-concise-responses
nexus edit pref-concise-responses    # opens $EDITOR
nexus delete pref-concise-responses
```

---

## Context injection

```sh
nexus context "testing strategy"           # manual context lookup
nexus context --no-dedupe                    # resend every memory even if this session has it
nexus session-start                           # SessionStart hook: resend memories after /clear or compaction
nexus context --hook --semantic            # used by UserPromptSubmit hook (reads query from stdin JSON)
nexus context --semantic                   # run keyword + vector similarity search
nexus context --project riskonnect         # include project-scoped memories
nexus context -n 10                        # override keyword/semantic result limit (default: 5)
nexus context --high-weight-cap 5          # override always-on pool size (default: 3)
```

The hook injects up to 5 keyword-relevant memories + up to 5 vector-similarity memories + 3 top-weight always-on memories, all deduplicated and filtered to `confidence >= 0.5`. Total injection is typically 6–10 items.

---

## Feedback

```sh
nexus feedback <id> helpful   # weight +0.05 (max 1.0)
nexus feedback <id> wrong     # lower trust; active → contested
nexus feedback <id> stale     # lower trust; active/contested → archived
```

---

## Retroactive audit and migration

The P2 audit workflow separates analysis, human decisions, mutation, and
rollback. `analyze` never changes vault files.

See [Audit and Repair](audit-and-repair.md) for the detector reference, how to
interpret a finding, and the manual repair playbook.

```sh
nexus audit analyze                              # semantic + deterministic checks; plan saved in the vault's _migrations/plans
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
nexus audit run --apply                          # bulk update: repeat analyze/approve-safe/apply
```

`audit run` loops until no low-risk, review-free actions remain and prints
what is left for review; see
[Bulk updates](audit-and-repair.md#bulk-updates-audit-run).

Comma-separate multiple IDs for `--approve`, `--reject`, or `--actions`.
Reviewing a plan updates its integrity hash. Applying requires that exact plan,
an unchanged vault fingerprint, and at least one approved mechanical action.
Manual/model-assisted findings remain review-only and cannot be applied by the
engine. A successful apply report also includes the same historical-episode
retrieval check exposed by `audit verify`.

Artifacts are stored below `{vault}/_migrations/`:

- `snapshots/<plan-hash>/` — original memory Markdown and provenance;
- `journals/<plan-hash>.json` — resumable per-action checkpoints;
- `reports/<plan-hash>.json` — final state and rollback guard.

If apply stops midway, run the same command with the same plan to resume. A
second run after completion is a no-op. Rollback fails closed if memories,
provenance, the report, or the snapshot changed after apply.

Semantic analysis uses the local embedding model. `--llm` is opt-in and sends
bounded content to the configured Claude model only after a local privacy
preflight. Memories already marked non-automatic/non-normal, plus records with
locally detected credential-like content, are excluded from that request.

---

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
nexus episode list --hook             # JSON output for SessionStart hook
nexus episode get ep-2026-06-nexus-phase-2-impl
```

---

## Auth

Extraction and reflection call Claude and need credentials. Configure them with either a Claude
subscription token or an `ANTHROPIC_API_KEY`. See [installation.md](installation.md#authenticate)
for the full setup.

```sh
nexus auth login                      # run `claude setup-token`, store the result at ~/.nexus/auth.json (0600)
nexus auth login --token sk-ant-...   # store a token directly (non-interactive)
nexus auth status                     # show the active source and a masked credential; exits 1 if none
nexus auth status --verify            # additionally call the API to confirm the credential works
nexus auth logout                     # delete the stored token
```

Credentials resolve in order: `ANTHROPIC_API_KEY` → `ANTHROPIC_AUTH_TOKEN` → `~/.nexus/auth.json`.
The stored token is never printed — `status` masks it to its `sk-ant-oat01-****` prefix.

`nexus auth login` reads the token automatically — no copy/paste. `claude setup-token` only
prints the token when its stdout is a terminal, so Nexus runs it under `script(1)`, which gives
it a real pty while still capturing the output. You see the browser prompt and the session as
normal. On Windows, or if `script` is unavailable, it falls back to a hidden paste prompt.

`nexus auth login --token <token>` skips the browser flow entirely and needs no terminal — use it
in CI or when you already have a token.

Tokens are validated before being stored. A token pasted twice, or copied with surrounding text,
is rejected with the reason rather than saved — the API's response to a malformed token is an
opaque `401 OAuth access token is invalid`, which is much harder to diagnose after the fact.

`nexus auth status` reports what is *configured*; it makes no network call, so it cannot tell a
valid token from a revoked one. Add `--verify` to make a minimal API call and find out. If
extraction fails with credentials present, `~/.nexus/extract.log` names the actual cause — a 401,
a 429, and an unreachable network are reported distinctly.

`login` needs an interactive terminal: `claude setup-token` prompts for confirmation and waits on
a browser approval, so it cannot run from Claude Code's `!` prompt, a pipe, or CI. Those callers
should use `--token` or set `ANTHROPIC_AUTH_TOKEN`.

> Passing `--token` puts the secret in your shell history and in `ps` output. Prefer
> `ANTHROPIC_AUTH_TOKEN` for CI, or prefix the command with a space where your shell is configured
> to skip such lines.

---

## Maintenance

```sh
nexus status                          # memory counts by tier/project
nexus status --stale-details          # explain retention/stale handling for every memory
nexus metrics                         # injection token overhead stats (turns, avg tokens, sparkline)
nexus metrics --json                  # machine-readable output
nexus decay                           # apply time-based weight decay (normally run by Stop hook)
nexus decay --dry-run                 # preview without writing
nexus prune                           # remove unused low-weight memories; report conflicts
nexus prune --dry-run
nexus prune --max-age 60              # custom age threshold in days (default: 90)
nexus reflect                         # consolidate via Claude: merge duplicates, prune stale
nexus reflect --dry-run               # preview the plan without applying changes
nexus reflect --type preference       # reflect on one type only (reduces batch count)
nexus reflect --verbose               # print raw Claude responses per batch
nexus export ./backup                 # export all memories + episodes
nexus import ./backup                 # import from export (skip conflicts)
nexus import ./backup --merge         # overwrite on conflict
nexus import ./backup --dry-run
nexus migrate                         # one-time: migrate flat vault to tiered structure
nexus audit analyze                   # create a read-only retroactive cleanup plan
nexus audit plan <plan>               # inspect plan actions and review state
nexus audit review <plan> ...         # approve/reject actions
nexus audit apply <plan> --dry-run    # validate an approved plan without writes
nexus audit apply <plan>              # safely apply with snapshot + resume journal (omit <plan> to choose from a list)
nexus audit rollback <report>         # restore a verified pre-apply snapshot
nexus history <id>                    # git history for a memory file (requires vault tracked in git)
nexus config                          # show ~/.nexus/config.json
nexus index                           # build/refresh vector index
nexus index --force                   # full rebuild from scratch
```

`nexus status` also reports extraction backlog, current stale-candidate counts,
the last prune run, and the latest verified audit-apply report. Use
`--stale-details` to see why each memory is retained or considered stale.

The index is a disposable cache. Current builds create one or more deterministic
chunk vectors per memory so facts near the end of a long body remain searchable.
Run `nexus index --force` after upgrading to rebuild an older single-vector
index with lifecycle, temporal, injection-policy, and canonical-project metadata.

---

## Provenance

Nexus records a lightweight event log at `{vault}/_provenance/events.jsonl`. Events are appended automatically at every meaningful write operation: `created`, `edited`, `feedback`, `reinforced`, `merged`, `deleted`, `pruned`. The log is plain JSONL — greppable, diffable, never embedded in LanceDB.

**Backfill** populates synthetic `created` events for memories that existed before provenance tracking was introduced. It is idempotent — safe to run multiple times.

```sh
nexus provenance backfill             # emit created events for all pre-existing memories
nexus provenance backfill --dry-run   # preview without writing
```

Run the backfill once after upgrading. New memories are logged automatically from this version onward.

The provenance timeline and trust badge are visible in `nexus viz` — open the detail panel for any memory and expand the Provenance accordion.

---

## Visualizer

```sh
nexus viz                             # launch dashboard at http://localhost:7842
nexus viz --port 4000                 # custom port
nexus viz --threshold 0.65            # similarity threshold for graph edges (default: 0.72; lower = more edges)
```

Opens a browser dashboard with:

- **Network Graph** — D3 force-directed graph. Nodes colored by type, sized by centrality (degree in the similarity graph). Edges connect memories with cosine similarity ≥ threshold. Drag nodes, scroll to zoom.
- **Semantic Map** — PCA scatter: the 384-dim embedding vectors projected to 2D so you can see which memories cluster together semantically.
- **KPIs** — complete memory table sortable by any column (click row to open detail panel, hover to mark for deletion). Token-usage section shows total injections, avg tokens/turn, avg memories/turn, and a 14-day sparkline; data comes from `~/.nexus/metrics.jsonl` via `GET /api/metrics`. Distribution section shows weight, access-count, and created-over-time histograms plus type/tier breakdown bars. Health flags section lists stale (would-be-pruned), low-confidence (< 0.5), orphaned (no edges), and never-accessed memories as expandable counts — each item clickable to open the detail panel.
- **Episodes** — reverse-chronological timeline of session episodes grouped by month, sourced via `GET /api/episodes`. Per-episode: title, date, project chip, tag chips, expandable plain-text summary, and linked-memory chips (click to select the node in the graph). Shows "(none linked)" when `memoryIds` is empty.
- **Sidebar** — total count, per-type breakdown (click a type row to dim others), top 8 by access count, bottom 8 by weight.
- **Detail panel** — click any node to inspect weight, confidence, centrality, access stats, tags, and full content. Inline edit and delete. Shows an Episodes section listing episodes that reference the memory; clicking an episode switches to the Episodes tab scrolled to that episode.
- **Deletion queue** — mark memories from the detail panel or KPI table; click "Delete Marked Memories" to execute. Deletions apply immediately to the vault and LanceDB, and the graph updates in place.
- **Refresh** — re-scans vault and recomputes graph without restarting the server. Also clears the metrics and episodes caches so the KPI and Episodes tabs reload fresh data.

The server is localhost-only (`127.0.0.1`), same-origin (no CORS headers), and validates the `Host` header against `localhost:<port>` and `127.0.0.1:<port>` to guard against DNS-rebinding attacks.

**API endpoints:**
- `GET /` — dashboard HTML
- `GET /api/data` — recomputes graph from live vault
- `GET /api/metrics` — injection metrics from `~/.nexus/metrics.jsonl`; returns `{ summary, records }` (200 with `summary: null` when file is absent)
- `GET /api/episodes` — all episodes sorted newest-first; returns `[]` when none exist
- `PATCH /api/memories/:id` — edit content/tags/weight/confidence (calls `updateMemory`)
- `DELETE /api/memories/:id` — delete a memory (calls `deleteMemory`)

Requires the vector index to exist. Run `nexus index` first if you haven't already.
