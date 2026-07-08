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

    VIZ[Obsidian\ngraph + editor]

    H1 -->|30s budget| CLI
    H2 --> CLI
    HS --> CLI
    Claude -->|tool call| MCP
    CLI --> VAULT
    MCP --> VAULT
    VAULT --> MD
    VAULT --> EMB
    EMB --> VEC
    MD --> VIZ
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
└── _lancedb/            # LanceDB vector index (binary, not human-edited)
```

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

LanceDB stores one record per memory: `{ id, vector, type, tier, project, filePath }`. Content and frontmatter stay in Markdown — the vector store is an index, not a source of truth. The `filePath` enables O(1) lookups from ID without scanning the vault.

`_distance` from LanceDB is squared L2. For unit vectors (which `all-MiniLM-L6-v2` produces): `cosine_similarity = 1 - (_distance / 2)`.
