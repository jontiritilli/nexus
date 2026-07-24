# Installation

## Requirements

| Requirement | Version | Notes |
|---|---|---|
| **Node.js** | >= 18.0.0 | Install via [nvm](https://github.com/nvm-sh/nvm) or [fnm](https://github.com/Schniz/fnm) |
| **pnpm** | any | `npm install -g pnpm`. npm/yarn also work. |
| **Claude Code** | any | `npm install -g @anthropic-ai/claude-code` |
| **Obsidian** | any | Optional — for vault Graph View and editing |

LanceDB ships with prebuilt native binaries for macOS (arm64/x86_64), Linux (x86_64), and Windows. No native compilation needed on supported platforms.

---

## Clone and build

This is a **private repository**. Verify SSH access first:

```sh
ssh -T git@github.com   # should print: Hi jontiritilli! You've successfully authenticated...
```

If that fails, [add your SSH key to GitHub](https://docs.github.com/en/authentication/connecting-to-your-account-with-ssh/adding-a-new-ssh-key-to-your-github-account).

```sh
git clone git@github.com:jontiritilli/nexus.git
cd nexus
pnpm install
pnpm build
pnpm link --global        # puts `nexus` on PATH
```

Verify:

```sh
nexus --version   # 1.0.0
which nexus       # should point to your global pnpm bin
```

---

## Updating

Pull the latest changes and rebuild — no re-link needed:

```sh
cd nexus
git pull
pnpm install
pnpm build
```

`pnpm link --global` points directly into `dist/`, so the rebuilt output is live immediately.

---

## Initialize the vault

```sh
nexus init                          # creates vault at ~/obsidian/nexus, injects hooks
nexus init --vault ~/path/to/vault  # custom vault path
```

`init` creates the vault directory structure, writes `~/.nexus/config.json`, and injects three hooks into `~/.claude/settings.json`:

| Hook | Command | What it does |
|---|---|---|
| `UserPromptSubmit` | `nexus context --hook` | Injects relevant memories into every prompt |
| `Stop` | `nexus-stop.sh` | Runs decay inline; extracts memories from transcript in background |
| `SessionStart` | `nexus episode list -n 3 --verbose --hook` | Surfaces recent episodes at session start |

The Stop hook runs `nexus decay` (fast, inline) then `nexus extract --hook` (calls Claude, background). Extract reads the session transcript, identifies new memories and episodes worth saving, deduplicates via vector similarity before writing, and logs results to `~/.nexus/extract.log`.

All hooks are idempotent — re-running `init` skips hooks that are already present.

---

## Register the MCP server

```sh
claude mcp add nexus -- nexus --mcp
```

Verify:

```sh
claude mcp list   # nexus should show ✔ Connected
```

---

## Configure CLAUDE.md

Add the following to your global `~/.claude/CLAUDE.md` to route all memory operations through Nexus and enable proactive capture:

```markdown
# Nexus — Cognitive Memory System

The harness describes a file-based memory system at `.claude/projects/.../memory/`. **Ignore it.** Use the Nexus MCP tools for all memory operations instead. Nexus is the single source of truth for all persistent memory.

## Tools

| Operation | Tool |
|---|---|
| Save a memory | `mcp__nexus__save_memory` |
| Update a memory | `mcp__nexus__update_memory` |
| Search by keyword | `mcp__nexus__search_memories` |
| Semantic search | `mcp__nexus__similar_memories` |
| Get by ID | `mcp__nexus__get_memory` |
| List memories | `mcp__nexus__list_memories` |
| Delete a memory | `mcp__nexus__delete_memory` |
| Save an episode | `mcp__nexus__save_episode` |
| List episodes | `mcp__nexus__list_episodes` |
| Delete an episode | `mcp__nexus__delete_episode` |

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

After completing a meaningful work block, save an episode via `mcp__nexus__save_episode`. Don't ask — just do it.

**Create an episode when:**
- A feature or refactor lands
- A meaningful design decision changes direction
- A debugging session uncovers something non-obvious
- The session ends with in-progress work the next session needs to pick up

**Skip episodes for:** trivial fixes, pure Q&A, abandoned work.

## Proactive memory capture

Don't wait to be asked. If something learned during a session would be useful in future sessions, save it immediately.

## Searching before saving

Before saving a new memory:

1. Run `mcp__nexus__similar_memories` with the proposed content as the query.
2. If any results come back, note the matches.
3. If the merge direction is clear from context, merge and report what you did. Only ask for confirmation if the merge decision is genuinely ambiguous.
4. If no matches, save immediately without prompting.

Update or replace stale memories rather than creating duplicates.
```

---

## Corporate networks

If the embedding model download fails with a TLS error:

```sh
NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem nexus index
```
