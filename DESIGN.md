# Claude Memory System — Design Document

> Living document — updated after each design question.

---

## 1. Purpose

**Decision:** A persistent, tiered memory layer for Claude Code that makes every new session feel like a continuation of ongoing work — not a cold start. Claude progressively learns how Jon works, what's true about each project, and what happened recently, then retrieves and injects the right context automatically.

**Rationale:** Claude is stateless by default. Without memory, every session requires re-establishing preferences, project context, and prior decisions. The goal is a collaborator that accumulates understanding over time — so corrections don't need to be repeated, project architecture is recalled without re-reading code, and personal working style is honored automatically.

**Success metric:** Jon does not repeat himself. A session started Monday feels continuous with one from the previous week.

---

## 2. API Surface

**Decision:** Four thin CLI scripts as the boundary between Claude Code hooks and the vector store:

| Script | Direction | Purpose |
|---|---|---|
| `memory_search.py <query>` | Claude → store | Semantic retrieval at session start / mid-turn |
| `memory_write.py <text> --tier global\|project\|session` | Claude → store | Save a memory (auto or confirmed) |
| `memory_prune.py` | store → store | Background aging, conflict detection |
| `memory_viz.py` | store → browser | Launch ChromaViz 3D embedding explorer |

Plus a `/memory` Claude Code skill for explicit `save`, `search`, `forget`, `viz`, `status` commands.

Hooks (`UserPromptSubmit`, `Stop`) call these scripts via shell.

**Rationale:** Thin CLI boundary keeps the system fast, debuggable, and portable.

---

## 3. Data Model

**Decision:** ChromaDB embedded as source of truth. No markdown mirror. Visualization via `chromaviz` (`visualize_collection(collection)` opens a 3D tSNE browser view locally).

### Collections

| Collection | Scope | Retention |
|---|---|---|
| `global` | User-level — preferences, patterns, style | Permanent (aging only) |
| `project_{name}` | Per-repo — decisions, context, goals | Permanent (aging only) |
| `session_{id}` | Current conversation | Ephemeral — promoted or discarded at session end |

### Memory Record Schema

```json
{
  "id": "uuid",
  "content": "plain text memory",
  "embedding": ["vector via sentence-transformers"],
  "metadata": {
    "tier": "global | project | session",
    "type": "preference | pattern | context | style",
    "project": "repo name (project tier only)",
    "created_at": "ISO8601",
    "last_accessed": "ISO8601",
    "access_count": 0,
    "confidence": 0.0,
    "tags": "comma,separated"
  }
}
```

### Conflict Resolution
When two memories contradict: **more specific tier wins** (project > global). Within the same tier: **higher `access_count` × recency score wins**. Conflicts flagged during prune are surfaced to Claude for resolution, not silently dropped.

### Visualization
`chromaviz` (https://github.com/mtybadger/chromaviz) — `pip install chromaviz`. One-liner: `visualize_collection(collection)` launches an interactive 3D tSNE view in the browser. No separate server required.

```mermaid
erDiagram
    MEMORY_RECORD {
        string id PK
        string content
        string tier
        string type
        string project
        string created_at
        string last_accessed
        int access_count
        float confidence
        string tags
    }
    GLOBAL_COLLECTION ||--o{ MEMORY_RECORD : contains
    PROJECT_COLLECTION ||--o{ MEMORY_RECORD : contains
    SESSION_COLLECTION ||--o{ MEMORY_RECORD : contains
```

**Rationale:** ChromaDB embedded means zero server overhead. ChromaViz solves visualization without any custom build. Session memories are ephemeral — only promoted or high-confidence records graduate to global/project, preventing noise accumulation.

---

## 4. Auth & Access Control

**Decision:** Single-user, single-machine. No auth layer. The store lives at `~/.claude/memory/` — owned by the local user, readable only by local processes. Portability is automatic: `~/.claude/` is already synced (dotfiles, iCloud, or equivalent), so the memory store travels with the machine setup.

**Rationale:** Adding auth to a local embedded store would be pure overhead. OS filesystem permissions are sufficient. Cross-machine sync is out of scope — handled by whatever dotfile strategy is already in place.

---

## 5. Dependencies

**Decision:**

| Package | Purpose | Notes |
|---|---|---|
| `chromadb` | Embedded vector store (sqlite-backed, zero server) | latest stable |
| `sentence-transformers` | Local embeddings — model: `all-MiniLM-L6-v2` | 22MB, ~5ms/query |
| `chromaviz` | 3D tSNE visualization via browser | latest stable |
| `click` | CLI arg parsing | latest stable |

**Embedding model:** `all-MiniLM-L6-v2` — fast and small. Speed is the primary constraint: the system must feel non-existent at session start. `all-mpnet-base-v2` (3× larger, 2× slower) is explicitly rejected.

**Runtime:** Python venv isolated at `~/.claude/memory/.venv`. Scripts invoked via absolute venv path. No global Python pollution.

**Rationale:** Every dependency chosen for invisibility. If any script adds perceptible latency to the prompt loop, it gets cut or made async.

---

## 6. Error Handling

**Decision:** Fail silent on read, report on write failure, never block the chat.

| Failure | Behavior |
|---|---|
| `memory_search.py` crashes | Inject nothing, continue silently |
| `memory_write.py` fails | Report inline to Claude (surfaced in response), log to `~/.claude/memory/errors.log` |
| `memory_prune.py` fails | Log only, skip silently |
| Any script exceeds 2s | Hard kill, continue — prompt never waits |
| Venv / store missing | Self-heal on next session start, not mid-prompt |

**Rationale:** The memory layer is an enhancement, not load-bearing. Claude must always work without it. Write failures are worth knowing about (a memory may have been lost), but they don't warrant stopping the conversation. Read failures are invisible by design — stale or missing context is preferable to a blocked prompt.

---

## 7. Testing Strategy

**Decision:** Three layers, no coverage bar.

| Layer | What | How |
|---|---|---|
| Unit | Each Python script in isolation | Fixed vector mocks (no model load), instant, offline |
| Integration | Hook-to-store round trip | Real temp ChromaDB instance, no mocks |
| Behavioral | Hooks don't break Claude | `claude -p "hello"` with hooks active, must exit clean in <3s |

**Rationale:** This is a local enhancement tool, not a production service. Correctness at the boundaries matters; line coverage does not. The behavioral test is the most important — it catches latency regressions and crashes before they pollute real sessions.

---

## 8. Observability

**Decision:** Minimal local surface only. A supercharger, not a giant wing.

| Signal | Where |
|---|---|
| Write failures, timeouts, crashes | `~/.claude/memory/errors.log` (append-only, rotated at 1MB) |
| Counts, latency, prune timestamps | `~/.claude/memory/stats.json` (updated each write/search) |
| Human-readable status | `/memory status` — reads stats.json, prints one block |

**`/memory status` output:**
```
global: 47 memories  last pruned: 2 days ago
project/riskonnect-heatmaps: 12 memories
avg search latency: 38ms
errors (last 7d): 0
```

No dashboards. No metrics services. The signal that it's working is that sessions feel continuous.

**Rationale:** Every observability surface added is surface to maintain. Two files and one command is the ceiling.

---

## 9. Deployment

**Decision:** Everything lives under `~/.claude/`. Delivered by a single idempotent shell script.

### Directory Layout

```
~/.claude/
  memory/
    .venv/              ← isolated Python env
    chroma/             ← ChromaDB data files
    scripts/            ← memory_search.py, memory_write.py, memory_prune.py, memory_viz.py
    errors.log
    stats.json
  skills/
    memory.md           ← /memory skill
  settings.json         ← hooks registered here
```

### Installer

`install-claude-memory.sh` — run once, idempotent (safe to re-run to upgrade or repair):

1. Create directory structure
2. Create Python venv at `~/.claude/memory/.venv`
3. `pip install chromadb sentence-transformers chromaviz click`
4. Drop Python scripts into `~/.claude/memory/scripts/`
5. Install `/memory` skill to `~/.claude/skills/memory.md`
6. Patch `~/.claude/settings.json` to register `UserPromptSubmit` and `Stop` hooks

**Model download:** lazy — happens on first `memory_search.py` call, not at install time. Install is fast.

**Rationale:** Single script, single location, no global Python pollution, no services to start. The whole system is a directory you can inspect, copy, or delete.

---

## 10. Rollout Plan

**Decision:** Full mode from day one. No staging.

1. Run `install-claude-memory.sh`
2. Start a Claude Code session — hooks are live immediately
3. Use `/memory status` after a few sessions to verify memories are accumulating
4. Use `/memory viz` to inspect the embedding space visually

**Escape hatch:** `CLAUDE_MEMORY=off` disables all hooks without touching `settings.json`.

**Rationale:** This is a personal local tool, not a production service. Staged rollout adds friction with no benefit. If something is wrong, the escape hatch + error log is sufficient to diagnose and recover.

---

## Architecture Overview

```mermaid
flowchart TD
    subgraph Claude Code Session
        H1[UserPromptSubmit hook\ninjects top-N memories into context]
        H2[Stop hook\nextracts + saves memories]
        SK[/memory skill\nexplicit save / search / forget / viz / status]
    end

    subgraph Python Scripts - ~/.claude/memory/scripts
        S[memory_search.py\nembeds query → cosine search]
        W[memory_write.py\nembeds content → upsert]
        P[memory_prune.py\nage out + conflict detection]
        V[memory_viz.py\nvisualize_collection]
    end

    subgraph ChromaDB Embedded - ~/.claude/memory/chroma
        G[(global\npreferences · patterns · style)]
        PR[(project_name\ndecisions · context · goals)]
        SE[(session_id\nephemeral)]
    end

    subgraph Observability
        LOG[errors.log]
        STATS[stats.json]
        VIZ[ChromaViz 3D browser]
    end

    H1 -->|2s timeout, fail silent| S
    H2 -->|report on failure| W
    H2 --> P
    SK --> S & W & P & V

    S --> G & PR & SE
    W --> G & PR & SE
    P -->|age · dedupe · conflict| G & PR
    V --> VIZ

    W -->|on failure| LOG
    S & W -->|latency · counts| STATS
```

**Tier override rule:** project > global. More specific always wins on conflict.
**Speed contract:** every hook script must return in < 2s or be killed. The prompt never waits.
**Escape hatch:** `CLAUDE_MEMORY=off` disables all hooks instantly.
