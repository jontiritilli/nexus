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
        AUDIT[Audit migration\nplan + review + rollback]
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
    CLI --> AUDIT
    AUDIT --> VAULT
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
├── _lancedb/            # LanceDB vector index (binary, rebuildable cache)
├── _provenance/         # append-only semantic event logs
└── _migrations/         # P2 snapshots, journals, and apply reports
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
schema_version: 2
canonical_project_id: ""
summary: Prefers concise responses.
status: active
supersedes: []
observed_at: 2026-06-25T00:00:00.000Z
evidence_refs: [turn-42]
sensitivity: normal
injection_policy: automatic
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

LanceDB stores one or more records per memory. Short memories use one vector;
long bodies are split deterministically into overlapping, whitespace-bounded
chunks. Every chunk repeats the memory's summary, type, scope, and tags and maps
back to the same canonical memory ID. Search ranks chunks, keeps the strongest
score per canonical ID, and returns memories rather than duplicate chunk hits.

Each current-schema row also carries lifecycle and routing metadata:
`{ id, chunkId, chunkIndex, chunkCount, vector, type, tier, project,
canonicalProject, status, injectionPolicy, sensitivity, validFromMs,
expiresAtMs, filePath }`. This lets semantic search reject inactive, out-of-time,
non-injectable, or unrelated-project rows before ranking. The Markdown content
and frontmatter remain authoritative. Indexed paths are accepted only when they
resolve to a canonical memory location inside the active vault; stale absolute
paths copied from another vault are ignored and disk scanning takes over.

An index created by an older Nexus build remains readable and accepts chunked
updates without forcing an immediate rebuild. `nexus index --force` upgrades the
whole derived index to the current metadata-rich schema. The visualizer averages
and normalizes a memory's chunk vectors so each memory remains one graph node.

`_distance` from LanceDB is squared L2. For unit vectors (which `all-MiniLM-L6-v2` produces): `cosine_similarity = 1 - (_distance / 2)`.

## Portability and rebuild

The vector store is a rebuildable cache, never a source of truth. Every vector
is recomputed from the Markdown memory's structured identity plus deterministic
body chunks. `rebuildIndex()` and `nexus index --force` drop the LanceDB table
and rebuild every chunk vector from the Markdown files. The `_lancedb/`
directory can be deleted and reconstructed at any time.

The portable, durable layer is all plain text:

| Layer | Format | Role |
|---|---|---|
| Memories | Markdown + YAML frontmatter | Source of truth (content and intrinsic provenance) |
| LanceDB | Binary vector store | Rebuildable cache, safe to discard |

To move or back up the system, copy the text and let `nexus index --force` regenerate the vectors on the far side. `nexus export` / `nexus import` wrap this. Nothing about a memory's meaning is ever trapped inside LanceDB.

## Audit migration pipeline

P2 uses four explicit phases: analyze, review, apply, and rollback. Analysis
fingerprints canonical Markdown before and after scanning and refuses to emit a
plan if anything changed. Plan and independently verified action hashes make
review artifacts tamper-evident; body content is represented by a hash and
length. Schema-upgrade dependencies are explicit whenever another action
touches the same legacy record.

Apply verifies the current fingerprint and approved action set, takes a
checksum-protected snapshot, then journals each dependency-ordered mutation.
The migration lock drains active per-memory locks and blocks new writers until
apply finishes. A failed journal resumes with the same plan and action set.
Successful apply awaits affected embedding rebuilds and records a rollback
guard over both memory and provenance state. It also measures whether active,
in-scope memories explicitly linked from recent historical episodes remain
discoverable from those episodes' title and summary; misses are reported, not
silently rewritten. Rollback verifies the report, guard, snapshot path, and
every stored checksum before atomically restoring files. Any post-apply change
causes rollback to fail closed.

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
