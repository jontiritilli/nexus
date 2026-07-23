# Nexus

Personal memory vault for Claude Code. Stores preferences, patterns, decisions, and context as Markdown files. Exposes an MCP server for mid-conversation recall and a CLI for hooks and direct management.

Memories persist across sessions. Every Claude session injects relevant memories automatically via hooks. Weight decays over time when memories go unused; repeated cross-session relevance reinforces them.

---

## Quick start

```sh
git clone git@github.com:jontiritilli/nexus.git
cd nexus && pnpm install && pnpm build && pnpm link --global
nexus init
claude mcp add nexus -- nexus --mcp
```

See [docs/installation.md](docs/installation.md) for full setup including CLAUDE.md configuration.

---

## Documentation

| Doc | Description |
|---|---|
| [Architecture](docs/architecture.md) | System diagram, vault structure, hook wiring, vector store |
| [Installation](docs/installation.md) | Requirements, build, init, MCP registration, CLAUDE.md setup |
| [CLI Reference](docs/cli.md) | All CLI commands with flags and examples |
| [MCP Tools](docs/mcp-tools.md) | MCP tool reference, content format, type mapping |
| [Memory Management](docs/memory-management.md) | Weight lifecycle, decay, auto-reinforcement, search ranking |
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

## Memory Visualizer

`nexus viz` launches a local browser dashboard for exploring the vault:

```sh
nexus viz              # opens http://localhost:7842
nexus viz --port 4000  # custom port
nexus viz --threshold 0.65  # lower threshold = more edges
```

**Dashboard features:**
- **Network Graph** — force-directed graph; nodes sized by centrality, colored by type, edges = cosine similarity ≥ threshold. Drag, zoom, pan.
- **Semantic Map** — PCA scatter of the 384-dim embeddings; shows how memories cluster semantically.
- **KPIs** — complete memory table (sortable, click-to-inspect), token-usage stats and daily sparkline from `~/.nexus/metrics.jsonl`, distribution histograms (weight, access count, created over time, by type/tier), and expandable health flags (stale, low-confidence, orphaned, never-accessed).
- **Episodes** — reverse-chronological timeline of session episodes grouped by month. Linked-memory chips route to the node in the graph; collapsible summaries expand inline.
- **Sidebar** — total count, breakdown by type, top 8 by access count, bottom 8 by weight.
- **Detail panel** — click any node to inspect weight, confidence, centrality, tags, and full content. Shows episodes that reference the memory with a one-click jump to the Episodes tab.
- **Deletion queue** — mark memories from the detail panel or KPI table, confirm once, and they're deleted from the vault immediately.
- **Refresh** — re-scans vault and LanceDB without restarting the server.

Requires `nexus index` to have been run at least once so embeddings exist in LanceDB.

---

## Requirements

Node.js >= 18, pnpm, Claude Code. No Python. LanceDB ships prebuilt binaries.
