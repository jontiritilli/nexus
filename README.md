# Nexus

Personal memory vault — MCP server + CLI backed by an Obsidian vault. Stores preferences, patterns, context, and style notes as Markdown files with YAML frontmatter. Supports keyword search, semantic similarity search via local embeddings (no API key), and full CRUD via both MCP tools and a CLI.

## Features

- **MCP server** — exposes memory tools to Claude Code and other MCP clients
- **CLI** — add, search, list, edit, and delete memories from the terminal
- **Keyword search** — fast lexical search with tag and weight boosting
- **Semantic search** — local `all-MiniLM-L6-v2` embeddings via ONNX (runs offline after first download)
- **Obsidian-compatible** — memories are plain Markdown files you can open and edit directly

## Installation

```sh
git clone git@github.com:jontiritilli/nexus.git
cd nexus
pnpm install
pnpm build
pnpm link --global   # makes `nexus` available on PATH
```

### First-time setup

```sh
nexus init                          # create vault at ~/obsidian/nexus (default)
nexus init --vault ~/path/to/vault  # or a custom path
```

The vault path is stored at `~/.nexus/config.json`.

## CLI

```sh
# Add a memory
nexus add "Prefers concise responses with no trailing summaries" --type preference --tags "style,responses"
nexus add "Use integration tests, not mocks" --type pattern --title "testing-policy" --weight 0.9

# Search
nexus search "testing"          # keyword search
nexus similar "how to test"     # semantic similarity search
nexus search "testing" -v       # verbose: show full content

# List
nexus list
nexus list --type preference
nexus list --tags testing,ci

# Get / edit / delete
nexus get pref-concise-responses
nexus edit pref-concise-responses   # opens $EDITOR
nexus delete pref-concise-responses

# Build the semantic embedding index (run once after init, and after bulk imports)
nexus index
nexus index --force   # re-embed everything
```

### Memory types

| Type | Use for |
|---|---|
| `preference` | How you like things done; feedback and corrections |
| `pattern` | Recurring decisions, validated approaches |
| `context` | Role, project background, goals, external references |
| `style` | Communication or coding style notes |

## MCP server

Nexus exposes five tools to any MCP client:

| Tool | Description |
|---|---|
| `save_memory` | Save a new memory |
| `search_memories` | Keyword search |
| `similar_memories` | Semantic similarity search |
| `get_memory` | Fetch by ID |
| `list_memories` | List with optional type/tag filter |
| `delete_memory` | Remove by ID |

### Claude Code setup

Add to `~/.claude/settings.json` under `mcpServers`:

```json
{
  "mcpServers": {
    "nexus": {
      "command": "node",
      "args": ["/absolute/path/to/nexus/dist/index.js", "--mcp"]
    }
  }
}
```

Or if installed globally:

```json
{
  "mcpServers": {
    "nexus": {
      "command": "nexus",
      "args": ["--mcp"]
    }
  }
}
```

### Claude Desktop setup

Add the same block to `~/Library/Application Support/Claude/claude_desktop_config.json`.

## Semantic search

The first time you run `nexus index` or call `similar_memories`, the model (`all-MiniLM-L6-v2`, ~23 MB) is downloaded from HuggingFace and cached at `~/.nexus/models/`. All subsequent inference runs locally with no network access.

```sh
nexus index           # embed all un-indexed memories
nexus index --force   # re-embed everything
nexus similar "prefer short answers"
nexus similar "database testing strategy" --type pattern -n 3
```

Embeddings are persisted to `_embeddings.json` in the vault root. New memories added via `save_memory` or `nexus add` are embedded automatically on write.

### Corporate networks

If the model download fails with a TLS certificate error, set `NODE_EXTRA_CA_CERTS` to your organization's CA bundle:

```sh
NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem nexus index
```

## Vault structure

```
~/obsidian/nexus/
├── preferences/   # preference memories
├── patterns/      # pattern memories
├── context/       # context memories
├── style/         # style memories
├── _index.md      # auto-generated index (Obsidian-readable)
└── _embeddings.json
```

Each memory is a Markdown file with YAML frontmatter:

```markdown
---
id: pref-concise-responses
type: preference
tags: [style, responses]
created: 2026-06-25
weight: 0.8
---

Prefers concise responses with no trailing summaries.
```

## Config

```sh
nexus config   # show current config (~/.nexus/config.json)
```

To change the vault path after init:

```sh
nexus init --vault ~/new/path
```
