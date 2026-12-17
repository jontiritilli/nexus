# Claude Memory System — Design Document

> Historical design from the first phase. See the [current architecture](../architecture.md) and [plan index](index.md).

---

## 1. Purpose

**Decision:** A persistent, tiered memory layer that extends the existing Nexus TypeScript MCP server so every Claude Code session feels like a continuation of ongoing work — not a cold start. Claude learns how the user works, what's true about each project, and what happened recently, then retrieves and injects that context automatically — both at session start (via hooks) and mid-conversation (via MCP tools).

**Success metric:** The user does not repeat themselves. A session started Monday feels continuous with one from the previous week.

---

## 2. Architecture

This is an evolution of the existing Nexus vault — not a rewrite. The vault logic, MCP wiring, markdown source of truth, and `all-MiniLM-L6-v2` embeddings are retained and extended.

```mermaid
flowchart TD
    subgraph Claude Code Session
        H1[UserPromptSubmit hook<br/>injects top-N memories into context]
        H2[Stop hook<br/>extracts + saves memories]
        SK["/memory skill<br/>save / search / forget / viz / status"]
    end

    subgraph Nexus
        CLI[CLI entry points<br/>nexus search / write / prune / viz / status]
        MCP[MCP Server<br/>mid-conversation proactive recall]
        VAULT[Vault Layer<br/>tier resolution + aging]
        EMB[Embeddings<br/>all-MiniLM-L6-v2]
    end

    subgraph Storage
        MD[Markdown files<br/>source of truth<br/>~/obsidian/nexus]
        VEC[(LanceDB<br/>vector index)]
    end

    VIZ[Obsidian<br/>graph + management UI]

    H1 -->|2s timeout, fail silent| CLI
    H2 -->|report on failure| CLI
    SK --> CLI
    Claude -->|mid-conversation tool call| MCP

    CLI --> VAULT
    MCP --> VAULT
    VAULT --> MD
    VAULT --> EMB
    EMB --> VEC
    MD --> VIZ
```

**Tier override rule:** project > global. More specific always wins on conflict.
**Speed contract:** CLI calls must return in < 2s or be killed.
**Escape hatch:** `CLAUDE_MEMORY=off` disables all hooks without touching settings.json.

---

## 3. Data Model

The existing Nexus frontmatter schema is extended with five new fields: `tier`, `project`, `last_accessed`, `access_count`, `confidence`.

### Markdown frontmatter (source of truth)

```yaml
---
id: pref-prefer-vitest-over-jest
type: preference          # preference | pattern | context | style
tier: global              # NEW: global | project | session
project: ""               # NEW: repo name when tier = project
tags: [testing, vitest]
created: 2026-06-25
last_accessed: 2026-06-25 # NEW
access_count: 0           # NEW
confidence: 0.9           # NEW: 0.0–1.0 — below 0.5 prompts for confirmation
weight: 0.8               # existing
---
Memory content here.
```

### Tiers

| Tier | Scope | Location | Retention |
|---|---|---|---|
| `global` | Preferences, patterns, style | `~/obsidian/nexus/global/` | Permanent (aging only) |
| `project` | Per-repo decisions, context, goals | `~/obsidian/nexus/projects/{name}/` | Permanent (aging only) |
| `session` | Current conversation | In-memory only | Promoted or discarded at session end |

### Conflict resolution
project > global. Within the same tier: `access_count × recency_weight` wins. Conflicts are surfaced to Claude during prune — not silently dropped.

```mermaid
erDiagram
    MEMORY {
        string id PK
        string content
        string type
        string tier
        string project
        string created
        string last_accessed
        int access_count
        float confidence
        float weight
        string tags
    }
    GLOBAL ||--o{ MEMORY : contains
    PROJECT ||--o{ MEMORY : contains
    SESSION ||--o{ MEMORY : contains
    PROJECT }|--|| REPO : scoped_to
```

---

## 4. API Surface

Two access paths into the same vault layer:

### CLI (hooks + /memory skill)

| Command | Purpose |
|---|---|
| `nexus search <query> [--tier] [--project]` | Semantic search, returns formatted context block |
| `nexus write <text> --tier --type [--project] [--confidence]` | Embed + upsert |
| `nexus prune` | Age scoring, conflict detection, cleanup |
| `nexus viz` | Launch vector visualization |
| `nexus status` | Print counts, latency, last prune |

### MCP tools (mid-conversation proactive recall)

Existing tools retained: `save_memory`, `search_memories`, `get_memory`, `list_memories`, `delete_memory`, `similar_memories`.

New tools added: `promote_session_memory` (session → global/project), `memory_status`.

---

## 5. Vector Store

**Decision: LanceDB** — embedded, in-process, TypeScript-native. No server, no Python dep.

ChromaDB was considered for ChromaViz compatibility, but visualization and memory management are handled by **Obsidian** (already connected to the vault at `~/obsidian/nexus`). Obsidian's graph view, tag filtering, and inline editing cover all interactive use cases. ChromaDB's only advantage disappears.

| | LanceDB (chosen) |
|---|---|
| Mode | Embedded, in-process |
| TypeScript | Native client (`vectordb`) |
| Server dep | None |
| Visualization | Obsidian (existing vault) |
| Scale | 100k+ vectors |

---

## 6. Dependencies

| Package | Purpose | Status |
|---|---|---|
| `@xenova/transformers` | Embeddings — `all-MiniLM-L6-v2` | Existing |
| `@modelcontextprotocol/sdk` | MCP server | Existing |
| `gray-matter` | Markdown frontmatter | Existing |
| `vectordb` (LanceDB) or `chromadb` | Vector store | To add |
| `commander` | CLI arg parsing | To add |

Minimal additions. All existing deps retained.

---

## 7. Error Handling

| Failure | Behavior |
|---|---|
| `nexus search` crashes | Inject nothing, continue silently |
| `nexus write` fails | Report inline to Claude + log to `~/.nexus/errors.log` |
| `nexus prune` fails | Log only, skip silently |
| CLI exceeds 2s | Hard kill — prompt never waits |
| MCP tool fails | Return error content block, do not throw |

---

## 8. Testing Strategy

| Layer | What | How |
|---|---|---|
| Unit | Vault functions in isolation | Fixed vector mocks, no model load |
| Integration | CLI round trip | Real temp vault + vector store |
| Behavioral | Hooks don't slow Claude | `claude -p "hello"` with hooks active, exits clean in <3s |

No coverage bar. Behavioral test is the regression guard.

---

## 9. Observability

| Signal | Where |
|---|---|
| Write failures, timeouts | `~/.nexus/errors.log` (rotated at 1MB) |
| Counts, latency, last prune | `~/.nexus/stats.json` |
| Human-readable | `nexus status` or `/memory status` |

```
global: 47 memories  last pruned: 2 days ago
project/riskonnect-heatmaps: 12 memories
avg search latency: 38ms
errors (last 7d): 0
```

---

## 10. Deployment

**Installer:** `install-nexus-memory.sh` — idempotent.

### Steps
1. `cd /path/to/nexus && npm install` (adds vector store + commander)
2. `npm run build`
3. Symlink `nexus` CLI to PATH
4. Write `/memory` skill to `~/.claude/skills/memory.md`
5. Patch `~/.claude/settings.json` with `UserPromptSubmit` + `Stop` hooks

### Layout after install
```
~/.nexus/
  errors.log
  stats.json
  config.json
~/obsidian/nexus/           ← existing Obsidian vault
  global/
  projects/
  _index.md
  _vectors/                 ← LanceDB or ChromaDB data
~/.claude/
  skills/memory.md
  settings.json             ← hooks registered
```

**Rollout:** Full mode from day one. `CLAUDE_MEMORY=off` to disable.

---

## Open Decisions

None — all decisions closed. Ready for Phase 2.
