# Nexus

Nexus stores personal and project knowledge as local Markdown files. Save a
decision from the command line, recall it from an MCP client, or let Claude Code
hooks surface relevant memories as you work.

## Quick start

With Git access, Node.js 22.12 or later, and pnpm installed, build the CLI
from this private repository. The global install links the current checkout.

```sh
git clone git@github.com:jontiritilli/nexus.git
cd nexus
pnpm install
pnpm build
pnpm add --global link:./
nexus --version
```

Try a save and search in a temporary vault. These commands use local storage
and work without Claude credentials. On first use Nexus may download its
embedding model to `~/.nexus/models/` for local semantic search.

```sh
demo_vault=$(mktemp -d)
NEXUS_VAULT_PATH="$demo_vault" nexus add "Orchard builds use pnpm" --type context --tags orchard
NEXUS_VAULT_PATH="$demo_vault" nexus search orchard --verbose
```

Look for the saved ID and the sentence in the search results. Omit the
per-command override to use your configured vault (default `~/obsidian/nexus`).

## Connect an assistant

- **Any MCP client** can launch `nexus --mcp` over standard input and output.
  See the [tool reference](docs/mcp-tools.md).
- **Claude Code** can also load recent work, recall memories automatically,
  extract new facts from transcripts, and run background maintenance.
  [Review what `nexus init` installs](docs/installation.md#initialize-the-vault)
  before enabling hooks.
- **Codex** can use the MCP server. Nexus also understands
  [Codex transcripts](docs/memory-management.md#codex-transcripts).

Extraction, reflection, and model-assisted audit send content to the configured
model provider. See [authentication](docs/installation.md#authenticate) and
[privacy](docs/privacy.md).

## Documentation

Start with the [documentation index](docs/index.md) for setup, recovery,
and design decisions. For day-to-day use, see the [CLI reference](docs/cli.md),
[memory lifecycle](docs/memory-management.md), and
[audit and repair guide](docs/audit-and-repair.md).
