# Nexus

Personal memory vault for Claude Code. Stores preferences, patterns, decisions, and context as Markdown files. Exposes an MCP server for mid-conversation recall and a CLI for hooks and direct management.

Memories persist across sessions. Every Claude session injects relevant memories automatically via hooks. Weight decays over time when memories go unused; repeated cross-session relevance reinforces them.

---

## Quick start

```sh
git clone git@github.com:jontiritilli/nexus.git
cd nexus && pnpm install && pnpm build && pnpm link --global
nexus init
nexus auth login
claude mcp add nexus -- nexus --mcp
```

See [docs/installation.md](docs/installation.md) for full setup including CLAUDE.md configuration.

---

## Authentication

Nexus calls Claude to extract memories from transcripts and to consolidate them with
`nexus reflect`. **Until you authenticate, extraction silently does nothing** — the Stop hook
runs, fails, and logs to `~/.nexus/extract.log`.

### Use your Claude subscription (no API key)

```sh
nexus auth login
```

Opens your browser for approval, then reads the token automatically — nothing to copy or paste:

```
✔ Token stored at /Users/you/.nexus/auth.json (mode 0600)
✔ Active credential: sk-ant-oat01-****
```

Requires the `claude` CLI, signed in, and an interactive terminal — `setup-token` prompts for
confirmation and waits on a browser approval. The token is long-lived, so this is a one-time step.

Under the hood: `claude setup-token` prints the token only to a terminal, so Nexus runs it under
`script(1)` to give it a pty while capturing the output. Where that isn't possible (Windows, no
`script`), it falls back to a hidden paste prompt.

### Or use an API key

```sh
export ANTHROPIC_API_KEY=sk-ant-api03-...
```

### Check it

```sh
nexus auth status
```

```
Active source: stored token
Credential:    sk-ant-oat01-****
Sent as:       Authorization: Bearer
Credentials:   configured
```

`status` reports what is configured; add `--verify` to make a real API call and confirm the
credential is still accepted.

Credentials resolve in order: `ANTHROPIC_API_KEY` → `ANTHROPIC_AUTH_TOKEN` → `~/.nexus/auth.json`.
An exported API key always wins, so a stored subscription token can't redirect billing away from
a key you set deliberately. Non-interactive contexts (CI, SSH, Claude Code's `!` prompt) can use
`nexus auth login --token <token>` or set `ANTHROPIC_AUTH_TOKEN` — neither needs a terminal.
Prefer the env var where a process list or shell history would capture the argument.

See [Authenticate](docs/installation.md#authenticate) for troubleshooting and rotation.

---

## Documentation

| Doc | Description |
|---|---|
| [Architecture](docs/architecture.md) | System diagram, vault structure, hook wiring, vector store |
| [Installation](docs/installation.md) | Requirements, build, init, MCP registration, CLAUDE.md setup |
| [CLI Reference](docs/cli.md) | All CLI commands with flags and examples |
| [MCP Tools](docs/mcp-tools.md) | MCP tool reference, content format, type mapping |
| [Memory Management](docs/memory-management.md) | Weight lifecycle, decay, auto-reinforcement, search ranking |
| [Audit and Repair](docs/audit-and-repair.md) | Detector reference, reviewing findings, and the manual repair playbook |
| [Design](docs/plans/design.md) | Original design document and architecture decisions |

---

## Memory types

| Type | Use for |
|---|---|
| `preference` | How you like things done; feedback and corrections |
| `pattern` | Recurring decisions, validated approaches |
| `context` | Role, project background, goals, references |
| `style` | Communication or coding style notes |
| `decision` | One-time architectural choices with rationale — never ages out |

---

## Retroactive Memory Audit

Nexus can analyze an existing vault into a durable, reviewable migration plan
without changing source memories:

```sh
nexus audit analyze --out ./nexus-audit.json
nexus audit verify --top-k 10 --episodes 100
nexus audit plan ./nexus-audit.json
nexus audit review ./nexus-audit.json --approve-safe
nexus audit apply ./nexus-audit.json --dry-run
```

Applying approved actions creates a snapshot and resumable journal first.
Completed plans are idempotent, and verified snapshots can be rolled back.

See [docs/audit-and-repair.md](docs/audit-and-repair.md) for what each detector
looks for, how to interpret and close out a finding, and how to repair records
by hand without desynchronizing the vector index. See
[docs/memory-management.md](docs/memory-management.md#5-retroactive-audit-and-migration)
for the apply-safety guarantees.

Semantic retrieval uses deterministic overlapping chunks for long memories and
collapses them back to one canonical result. Current indexes also filter
lifecycle, time window, injection policy, and project scope before ranking;
`nexus index --force` upgrades an older rebuildable index.

---

## Memory Visualizer

`nexus viz` launches a local browser dashboard for exploring the vault:

```sh
nexus viz              # opens http://localhost:7842
nexus viz --port 4000  # custom port
nexus viz --threshold 0.65  # lower threshold = more edges
```

**Dashboard features:**
- **Network Graph** — force-directed graph; nodes sized by mean pairwise similarity (threshold-independent centrality), colored by type, edges = cosine similarity >= threshold. Drag, zoom, pan.
- **Semantic Map** — PCA scatter of the 384-dim embeddings; shows how memories cluster semantically.
- **Memories** — sortable table of every memory (title, type, tier, weight, confidence, access count, age, last seen, centrality). Click a column to sort; click a row to inspect; hover to mark for deletion.
- **KPIs** — token-usage stats and 14-day sparkline from `~/.nexus/metrics.jsonl`, distribution histograms (weight, access count, created over time, by type/tier), and expandable health flags (stale, low-confidence, low-centrality, never-accessed).
- **Episodes** — reverse-chronological timeline of session episodes grouped by month. Linked-memory chips route to the node in the graph; collapsible summaries expand inline.
- **Sidebar** — total count, breakdown by type, top 8 by access count, bottom 8 by weight.
- **Detail panel** — click any node to inspect weight, confidence, centrality, tags, and full content. Shows episodes that reference the memory with a one-click jump to the Episodes tab.
- **Deletion queue** — mark memories from the detail panel or Memories table, confirm once, and they are deleted from the vault immediately.
- **Refresh** — re-scans vault and LanceDB without restarting the server. Clears metrics and episodes caches.

Requires `nexus index` to have been run at least once so embeddings exist in LanceDB.

---

## Requirements

Node.js >= 18, pnpm, Claude Code. No Python. LanceDB ships prebuilt binaries.
