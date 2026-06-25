# Nexus

Personal memory vault — MCP server + CLI backed by an Obsidian vault. Stores preferences, patterns, context, and style notes as Markdown files with YAML frontmatter. Supports keyword search, semantic similarity search via local embeddings (no API key), and full CRUD via both MCP tools and a CLI.

## Features

- **MCP server** — exposes memory tools to Claude Code and other MCP clients
- **CLI** — add, search, list, edit, and delete memories from the terminal
- **Keyword search** — fast lexical search with tag and weight boosting
- **Semantic search** — local `all-MiniLM-L6-v2` embeddings via ONNX (runs offline after first download)
- **Obsidian-compatible** — memories are plain Markdown files you can open and edit directly

## Installation

### Quick install

```sh
curl -fsSL https://raw.githubusercontent.com/jontiritilli/nexus/main/install.sh | sh
```

This clones nexus to `~/nexus`, builds it, and links the `nexus` command onto
your PATH. Re-running it later fast-forwards the clone and rebuilds; an existing
vault is left untouched. Override the location with `NEXUS_DIR=~/path sh`.

While the repo is private, `curl` can't fetch the script anonymously. Clone with
your own GitHub access first, then run the installer directly:

```sh
gh repo clone jontiritilli/nexus ~/nexus && ~/nexus/install.sh
```

### Installing with a coding agent

If a coding agent (Claude Code, Cursor, and the like) runs the installer for
you, it installs nexus globally but does not connect it to any project on its
own. After install, the agent should ask whether you want nexus enabled in the
project you're working in. If you say yes, it runs the per-project command for
you (see [Claude Code setup](#claude-code-setup)). Agent instructions live in
[`AGENTS.md`](AGENTS.md).

If you skip that step, or installed nexus yourself, connect it later from the
project you want it in:

```sh
cd ~/path/to/your/project
claude mcp add nexus --scope local -- nexus --mcp
```

Then run `/mcp` inside a Claude Code session in that project to confirm nexus is
connected. `/mcp` manages and inspects servers; the `claude mcp add` command is
what registers one.

### Manual install

```sh
git clone git@github.com:jontiritilli/nexus.git
cd nexus
pnpm install
pnpm build
pnpm setup                            # configures pnpm's global bin dir (once per machine)
ln -sf "$PWD/dist/index.js" "$(pnpm bin -g)/nexus"   # puts `nexus` on PATH
```

The built `dist/index.js` carries a `#!/usr/bin/env node` shebang, so a symlink
into pnpm's global bin dir is all you need. Open a new shell afterward so the
updated PATH takes effect, then `nexus --version` should work.

> On pnpm 10+, `pnpm link --global` is not used here: it requires a TTY and
> rewrites `package.json` with a self-link. The symlink above avoids both.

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

Claude Code registers MCP servers with the `claude mcp add` command (it writes
to `~/.claude.json`), not via `settings.json`. Run it inside a project to enable
nexus there only:

```sh
claude mcp add nexus --scope local -- nexus --mcp   # this project only
claude mcp add nexus --scope user  -- nexus --mcp   # every project
```

`/mcp` then lists "nexus" wherever it's registered. Restart Claude Code after
adding it so the session picks up the new server.

If `nexus` isn't on PATH (pnpm's global bin dir not configured), point Claude
Code at the built entry point instead:

```sh
claude mcp add nexus --scope user -- node ~/nexus/dist/index.js --mcp
```

### Claude Desktop setup

Claude Desktop reads MCP servers from
`~/Library/Application Support/Claude/claude_desktop_config.json`. Add a
`mcpServers` block there:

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

If `nexus` isn't on PATH, use the absolute entry point instead:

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
