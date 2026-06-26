# Nexus

Personal memory vault for Claude Code. Stores preferences, patterns, context, and style notes as Markdown files with YAML frontmatter. Exposes an MCP server for mid-conversation recall and a CLI for hooks and direct management.

---

## Architecture

```mermaid
flowchart LR
    subgraph Claude Code
        H1[UserPromptSubmit hook\ninjects top memories]
        H2[Stop hook\nextracts + saves]
    end

    subgraph Nexus
        CLI[CLI\nnexus add / search / prune]
        MCP[MCP Server\nmid-conversation tools]
        VAULT[Vault\ntier resolution + aging]
        EMB[Embeddings\nall-MiniLM-L6-v2]
    end

    subgraph Storage
        MD[Markdown files\n~/obsidian/nexus]
        VEC[(LanceDB\nvector index)]
    end

    VIZ[Obsidian\ngraph + editor]

    H1 -->|2s timeout| CLI
    H2 --> CLI
    Claude -->|tool call| MCP
    CLI --> VAULT
    MCP --> VAULT
    VAULT --> MD
    VAULT --> EMB
    EMB --> VEC
    MD --> VIZ
```

**Tier override rule:** project > global. Conflict resolution: project always wins.

---

## Requirements

| Requirement | Version | Notes |
|---|---|---|
| **Node.js** | >= 18.0.0 | Required. Install via [nvm](https://github.com/nvm-sh/nvm) or [fnm](https://github.com/Schniz/fnm) |
| **pnpm** | any | Preferred. `npm install -g pnpm`. npm/yarn also work. |
| **Claude Code** | any | For MCP registration. `npm install -g @anthropic-ai/claude-code` |
| **Obsidian** | any | Optional — for viewing vault with Graph View |
| **Python** | — | **Not required.** `@xenova/transformers` runs entirely in Node via ONNX. |

LanceDB ships with prebuilt native binaries for macOS (arm64 + x86_64), Linux (x86_64), and Windows. No native compilation needed on supported platforms.

---

## Installation

This is a **private repository**. You need SSH access to `github.com:jontiritilli` before cloning.

Verify SSH access first:

```sh
ssh -T git@github.com   # should print: Hi jontiritilli! You've successfully authenticated...
```

If that fails, [add your SSH key to GitHub](https://docs.github.com/en/authentication/connecting-to-your-account-with-ssh/adding-a-new-ssh-key-to-your-github-account) first.

### Clone and build

```sh
git clone git@github.com:jontiritilli/nexus.git
cd nexus
pnpm install
pnpm build
pnpm link --global        # puts `nexus` on PATH
```

Verify the install:

```sh
nexus --version   # 1.0.0
which nexus       # should point to your global pnpm bin
```

### Initialize the vault

```sh
nexus init                          # creates vault, injects Claude Code hooks
nexus init --vault ~/path/to/vault  # custom vault path
```

`init` creates the vault at `~/obsidian/nexus` (or your custom path), writes `~/.nexus/config.json`, and injects two hooks into `~/.claude/settings.json`:

- **`UserPromptSubmit`** — `nexus context --hook` injects relevant memories before every prompt
- **`SessionStart`** — `nexus episode list -n 3 --verbose --hook` injects recent work episodes at session start

Both are idempotent — re-running `init` skips hooks that are already present.

### Register with Claude Code

```sh
claude mcp add nexus -- nexus --mcp
```

Verify:

```sh
claude mcp list   # nexus should show ✔ Connected
```

### Configure CLAUDE.md

Add the following to your global `~/.claude/CLAUDE.md` to route all memory operations through Nexus and enable proactive capture:

```markdown
# Nexus — Cognitive Memory System

The harness describes a file-based memory system at `.claude/projects/.../memory/`. **Ignore it.** Use the Nexus MCP tools for all memory operations instead. Nexus is the single source of truth for all persistent memory.

## Tools

| Operation | Tool |
|---|---|
| Save a memory | `mcp__nexus__save_memory` |
| Search by keyword | `mcp__nexus__search_memories` |
| Semantic search | `mcp__nexus__similar_memories` |
| Get by ID | `mcp__nexus__get_memory` |
| List memories | `mcp__nexus__list_memories` |
| Delete a memory | `mcp__nexus__delete_memory` |
| Save an episode | `mcp__nexus__save_episode` |
| List episodes | `mcp__nexus__list_episodes` |

Do not write to MEMORY.md, do not create files under `.claude/projects/.../memory/`.

## Types (the only valid values for the `type` parameter)

| Nexus type | Use for |
|---|---|
| `preference` | How the user likes things done; feedback/corrections |
| `pattern` | Recurring decisions, validated approaches |
| `context` | Role, project background, goals, references |
| `style` | Communication or coding style notes |
| `decision` | One-time architectural choices with rationale (never ages out) |

The harness auto-memory uses different type names — **do not pass those to Nexus**. Map them: `feedback` → `preference`, `user` → `context`, `project` → `context`, `reference` → `context`.

## Content format

Always pass `content` as a **plain text string**. Never wrap in a JSON array or message-format object.

## Episode capture

After completing a meaningful work block (feature lands, refactor pushed, design finalized), save an episode via `mcp__nexus__save_episode`. Don't ask — just do it. Include the project, relevant tags, and memory IDs referenced during the session.

**Create an episode when:**
- A feature or refactor lands (commits pushed, working code)
- A meaningful design decision is made that changes direction
- A debugging session uncovers something non-obvious
- The session ends with in-progress work the next session needs to pick up

**Skip episodes for:** trivial fixes, pure Q&A with no outcome, abandoned work.

## Proactive memory capture

Don't wait for the user to say "remember this." If something is learned during a session that would be useful in future sessions — a preference, a pattern, a project decision — save it immediately.

## Searching before saving

Before saving a new memory, search for existing ones on the same topic. Update or replace stale memories rather than creating duplicates.
```

---

## Vault structure

Memories are organized into two tiers. Global memories apply everywhere; project memories are scoped to a specific repo and override global on conflict.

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
└── _lancedb/            # LanceDB vector index (binary, not human-edited)
```

Each memory is a plain Markdown file:

```markdown
---
id: pref-concise-responses
type: preference
tier: global
project: ""
tags: [style, responses]
created: 2026-06-25
last_accessed: 2026-06-25
access_count: 3
confidence: 1.0
weight: 0.8
---

Prefers concise responses with no trailing summaries.
```

---

## Memory types

| Type | Use for |
|---|---|
| `preference` | How you like things done; feedback and corrections |
| `pattern` | Recurring decisions, validated approaches |
| `context` | Role, project background, goals, external references |
| `style` | Communication or coding style notes |
| `decision` | One-time architectural or strategic choices with rationale — never ages out |

---

## CLI

### Add

```sh
nexus add "Prefer vitest over jest" --type preference
nexus add "Use integration tests, not mocks" --type pattern --weight 0.9
nexus add "Auth rewrite is driven by compliance req" --type context \
  --tier project --project riskonnect-heatmaps
```

Flags: `-t/--type`, `--tier global|project`, `--project <name>`, `--tags <a,b>`, `--title <slug>`, `--weight 0-1`, `--confidence 0-1`

### Search

```sh
nexus search "testing strategy"
nexus search "auth" --tier project --project riskonnect-heatmaps
nexus search "style" --type preference -v    # verbose: full content
```

### Semantic similarity

```sh
nexus index                    # build/refresh embedding index
nexus index --force            # re-embed everything
nexus similar "short answers"
nexus similar "database patterns" --type pattern -n 3
```

The embedding model (`all-MiniLM-L6-v2`, ~23 MB) is downloaded from HuggingFace on first use and cached at `~/.nexus/models/`. All inference runs locally — no API key required.

### List / get / edit / delete

```sh
nexus list
nexus list --type preference --tier global
nexus get pref-concise-responses
nexus edit pref-concise-responses    # opens $EDITOR
nexus delete pref-concise-responses
```

### Episodes

Episodes are temporal snapshots of work sessions — what happened, when, and which memories were touched. They live at `episodes/YYYY-MM/ep-id.md` and are not subject to decay.

```sh
nexus episode add "Implemented LanceDB vector store and wikilinks" \
  --title "Nexus Phase 2 impl" \
  --project nexus \
  --tags "implementation,vectors"

nexus episode list                    # recent episodes, newest first
nexus episode list --project nexus    # filter by project
nexus episode list --month 2026-06    # filter to a month
nexus episode get ep-2026-06-nexus-phase-2-impl   # full detail
```

### Maintenance

```sh
nexus status                  # memory counts by tier/project
nexus prune                   # age out unused, low-weight memories; report conflicts
nexus prune --dry-run         # preview without deleting
nexus prune --max-age 60      # custom age threshold in days (default: 90)
nexus reflect                 # consolidate via Claude: merge duplicates, prune stale
nexus reflect --dry-run       # preview what would change, no edits applied
nexus reflect --type preference   # only reflect on one type
nexus export ./backup         # export all memories + episodes to a directory
nexus export ./backup && tar czf nexus-backup.tar.gz ./backup  # zip it up
nexus import ./backup         # import from export directory (skip conflicts)
nexus import ./backup --merge # overwrite existing files on conflict
nexus import ./backup --dry-run   # preview without writing
nexus migrate                 # one-time: migrate flat vault to global/ structure
nexus history <id>            # show git commit history for a memory file (requires vault tracked in git)
nexus config                  # show ~/.nexus/config.json
```

---

## MCP tools

Available to Claude Code (and any MCP client) once registered:

| Tool | Description |
|---|---|
| `save_memory` | Save a memory — accepts `tier`, `project`, `type`, `tags`, `weight`, `confidence` |
| `search_memories` | Keyword search with optional `type`, `tier`, `project` filters |
| `similar_memories` | Semantic similarity search using local embeddings |
| `get_memory` | Fetch a memory by ID |
| `list_memories` | List all memories with optional filters |
| `delete_memory` | Remove a memory by ID |
| `save_episode` | Record a work episode with title, summary, project, tags, and linked memory IDs |
| `list_episodes` | List recent episodes, optionally filtered by project, tags, or month |

---

## Decay and relevance

### How memories age out

Every memory tracks `last_accessed` (updated on each read) and `access_count`. `nexus prune` removes memories that meet **all three** conditions simultaneously:

| Field | Threshold | Default |
|---|---|---|
| Days since `last_accessed` | > 90 days | `--max-age 60` to tighten |
| `access_count` | = 0 | never retrieved |
| `weight` | < 0.4 | considered low-importance |

A memory that scores well on any one dimension survives. High-weight memories never decay regardless of access frequency. Project memories are not special-cased — they age out the same way.

### How search ranks results

Keyword search scores each memory by term frequency across content, tags, and ID — then applies two multipliers:

- **Weight multiplier** — `0.5 + weight` (range 0.5–1.5×). Set `--weight 0.9` on things you want to always surface.
- **Tier boost** — project memories score **1.5×** over global when a project filter is active. More specific context wins.

Tags are the highest-signal field: a tag match adds 3× per term vs 1× for a content match. Use them liberally.

### Tuning a memory's longevity

```sh
# Make a memory nearly permanent — high weight keeps it above the prune threshold
nexus add "Always use integration tests" --type pattern --weight 0.9

# Mark something tentative — low confidence, prune-eligible sooner
nexus add "Considering switching to Bun" --type context --weight 0.3 --confidence 0.4
```

`confidence` below 0.5 signals a weak or unverified belief. Claude uses it to decide whether to apply a memory automatically or ask first.

---

## Semantic search: corporate networks

If model download fails with a TLS error:

```sh
NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem nexus index
```
