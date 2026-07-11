# CLI Reference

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
nexus feedback <id> wrong     # weight -0.1, confidence -0.2
nexus feedback <id> stale     # confidence -0.3
```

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

## Maintenance

```sh
nexus status                          # memory counts by tier/project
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
nexus history <id>                    # git history for a memory file (requires vault tracked in git)
nexus config                          # show ~/.nexus/config.json
nexus index                           # build/refresh vector index
nexus index --force                   # full rebuild from scratch
```
