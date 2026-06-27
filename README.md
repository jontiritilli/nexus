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

## Requirements

Node.js >= 18, pnpm, Claude Code. No Python. LanceDB ships prebuilt binaries.
