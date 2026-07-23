# Architecture

## System diagram

```mermaid
flowchart LR
    subgraph Claude Code
        H1[UserPromptSubmit hook\ninjects top memories]
        H2[Stop hook\nruns decay]
        HS[SessionStart hook\ninjects recent episodes]
    end

    subgraph Nexus
        CLI[CLI\nnexus add / search / context]
        MCP[MCP Server\nmid-conversation tools]
        VAULT[Vault\ntier resolution + aging]
        EMB[Embeddings\nall-MiniLM-L6-v2]
    end

    subgraph Storage
        MD[Markdown files\n~/obsidian/nexus]
        VEC[(LanceDB\nvector index)]
    end

    OBS[Obsidian\ngraph + editor]
    NVIZ[nexus viz\nbrowser dashboard]

    H1 -->|30s budget| CLI
    H2 --> CLI
    HS --> CLI
    Claude -->|tool call| MCP
    CLI --> VAULT
    MCP --> VAULT
    VAULT --> MD
    VAULT --> EMB
    EMB --> VEC
    MD --> OBS
    VAULT --> NVIZ
    VEC --> NVIZ
```

## Tiers

| Tier | Scope | Location |
|---|---|---|
| `global` | Applies everywhere | `~/obsidian/nexus/global/` |
| `project` | Scoped to a repo | `~/obsidian/nexus/projects/{slug}/` |

**Conflict rule:** project > global. The more specific tier always wins.

## Vault structure

```
~/obsidian/nexus/
├── global/
│   ├── preferences/
│   ├── patterns/
│   ├── context/
│   ├── style/
│   └── decisions/
├── projects/
│   └── {repo-slug}/
│       ├── preferences/
│       ├── patterns/
│       ├── context/
│       ├── style/
│       └── decisions/
├── episodes/
│   └── YYYY-MM/
└── _lancedb/            # LanceDB vector index (binary, rebuildable cache)
```

Underscore-prefixed entries (`_lancedb/`, and any future internal store) are skipped by the vault scan: `walkMarkdownFiles` and `listMarkdownFiles` ignore names starting with `_`, so they are never parsed as memories.

## Memory file format

Each memory is a plain Markdown file with YAML frontmatter:

```markdown
---
id: pref-concise-responses
type: preference
tier: global
project: ""
tags: [style, responses]
created: 2026-06-25T00:00:00.000Z
last_accessed: 2026-06-26T14:30:00.000Z
last_decayed: 2026-06-26T14:30:00.000Z
access_count: 3
confidence: 1.0
weight: 0.8
---

Prefers concise responses with no trailing summaries.
```

## Hook wiring

| Hook | Command | Purpose |
|---|---|---|
| `UserPromptSubmit` | `nexus context --hook --semantic` | Injects up to 8 relevant memories before each prompt (keyword + vector) |
| `Stop` | `nexus-stop.sh` | Decay weights + extract memories from transcript (background) |
| `SessionStart` | `nexus episode list -n 3 --verbose --hook` | Injects recent work episodes at session start |

All hooks fail silently — a Nexus error never blocks Claude.

The default UserPromptSubmit timeout is 30s with a 10,000 character output cap (per Claude Code hook documentation). Semantic search fits comfortably within this budget; p95 injection latency including vector search is tracked in `~/.nexus/metrics.jsonl`.

## Memory types

| Type | Use for |
|---|---|
| `preference` | How you like things done; feedback and corrections |
| `pattern` | Recurring decisions, validated approaches |
| `context` | Role, project background, goals, external references |
| `style` | Communication or coding style notes |
| `decision` | One-time architectural or strategic choices with rationale — never ages out or decays |

## Vector store

Embeddings are generated locally using `all-MiniLM-L6-v2` via `@xenova/transformers` (ONNX runtime, no Python). Model cached at `~/.nexus/models/` after first use (~23 MB download).

LanceDB stores one record per memory: `{ id, vector, type, tier, project, filePath }`. Content and frontmatter stay in Markdown. The `filePath` enables O(1) lookups from ID without scanning the vault.

`_distance` from LanceDB is squared L2. For unit vectors (which `all-MiniLM-L6-v2` produces): `cosine_similarity = 1 - (_distance / 2)`.

## Portability and rebuild

The vector store is a rebuildable cache, never a source of truth. Every vector is recomputed from `memoryEmbedText(m)` (tags plus content). `rebuildIndex()` and `nexus index --force` drop the LanceDB table and rebuild every vector from the Markdown files. The `_lancedb/` directory can be deleted and reconstructed at any time.

The portable, durable layer is all plain text:

| Layer | Format | Role |
|---|---|---|
| Memories | Markdown + YAML frontmatter | Source of truth (content and intrinsic provenance) |
| LanceDB | Binary vector store | Rebuildable cache, safe to discard |

To move or back up the system, copy the text and let `nexus index --force` regenerate the vectors on the far side. `nexus export` / `nexus import` wrap this. Nothing about a memory's meaning is ever trapped inside LanceDB.

## Visualizer

`nexus viz [--port 7842] [--threshold 0.72]` starts a local HTTP server (`src/viz/`) and opens a browser dashboard for exploring the vault. It reads the same Markdown and LanceDB data the rest of Nexus uses; it adds no new store. The server binds to `127.0.0.1`, enforces a `Host`-header check to block DNS-rebinding attacks, and serves no CORS headers — all access is same-origin by design.

- **Network Graph:** D3 force-directed graph. Nodes colored by type, sized by degree centrality in the cosine-similarity graph; edges connect memories with similarity at or above the threshold.
- **Semantic Map:** PCA scatter of the 384-dimensional embeddings, projected to 2D in-process (Gram-matrix power iteration, no added dependency).
- **KPIs:** complete memory table (sortable, click-to-inspect); token-usage stats (total injections, avg tokens/turn, 14-day sparkline) from `~/.nexus/metrics.jsonl` via `readMetrics`/`summarize`; distribution histograms (weight, access count, created-over-time, type/tier); expandable health flags (stale, low-confidence < 0.5, orphaned, never-accessed). The stale flag mirrors `pruneMemories` exactly. The tab is read-only with respect to the vault; the existing mark-for-deletion button on each table row routes through the same deletion queue as the graph views.
- **Episodes:** read-only reverse-chronological timeline of session episodes from `listEpisodes`. Episodes are grouped by month. Linked-memory chips (from `memory_ids` frontmatter) route to the memory's node in the graph. The delete endpoint is deliberately not exposed here; episode management stays in the CLI and MCP.
- **Sidebar metrics:** counts by type and tier, top by access count, lowest by weight, with a type filter.
- **Detail panel:** click a node to inspect weight, confidence, centrality, tags, and content, and to edit them inline (`PATCH /api/memories/:id` calls `updateMemory`) or delete (`DELETE /api/memories/:id` calls `deleteMemory`). When episodes reference the selected memory, an Episodes section lists them with a jump-link to the Episodes tab.
- **Deletion queue:** shift/cmd-click nodes, use "Mark N shown", or use the mark button in the KPI table to queue memories, then delete in one pass. Deletions apply to the vault and LanceDB immediately.

Routes: `GET /` (dashboard), `GET /api/data` (recomputes graph from live vault), `GET /api/metrics` (injection metrics; `{ summary, records }`, graceful empty state), `GET /api/episodes` (all episodes sorted newest-first), `PATCH` and `DELETE /api/memories/:id`. Because tag and content edits change the embedding, those edits trigger a graph reflow; weight and confidence edits do not. Metrics and episodes are cached client-side per page load; Refresh clears both caches.
