# Installation

For a CLI-only trial, follow the [quick start](../README.md#quick-start).
The `init` command below also configures Claude Code.

## Requirements

- Git access to the private repository, Node.js, and pnpm. The CLI declares
  Node 18 or later. Use Node 22.12 or later for the development toolchain.
- Claude Code for automatic Claude hooks or subscription login. Other MCP
  clients can run the server directly.
- Optional Obsidian for browsing the Markdown vault.

## Clone and build

This is a **private repository**. Verify SSH access before cloning it.

```sh
ssh -T git@github.com   # check the authenticated account
```

If that fails, [add your SSH key to GitHub](https://docs.github.com/en/authentication/connecting-to-your-account-with-ssh/adding-a-new-ssh-key-to-your-github-account).

```sh
git clone git@github.com:jontiritilli/nexus.git
cd nexus
pnpm install
pnpm build
pnpm add --global link:./  # link the current checkout into pnpm's global bin
```

Check the installed version and command path.

```sh
nexus --version   # 1.1.0-rc.3+g<source-revision>[.dirty]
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

The global link uses this checkout's `dist/` directory. New CLI processes
use the rebuilt output immediately. Restart running MCP clients to load it.

---

## Contributor setup

To rebuild `dist/` after Git merges and checkouts, run this once from the
Nexus repository root after installing dependencies.

```sh
pnpm setup:hooks
```

This opts the checkout into `.githooks`. The command checks the repository
and reports any conflicting `core.hooksPath`, including inherited settings.
Inspect an existing path with `git config --show-origin --get core.hooksPath`.
Only enable these hooks if you want automatic rebuilds of this checkout.

## Initialize the vault

Choose one command for the default or a custom persistent vault.

```sh
nexus init                          # configured path, initially ~/obsidian/nexus
nexus init --vault ~/path/to/vault  # save a different path
```

Nexus creates the vault directories, initializes `~/.nexus/config.json`, and
installs `~/.claude/hooks/nexus-stop.sh`. It registers five commands across
three events in `~/.claude/settings.json`.

| Event | Command | Effect |
|---|---|---|
| `UserPromptSubmit` | `nexus context --hook --semantic` | Selects [context](memory-management.md#context-injection) for the prompt using keyword and local vector search |
| `Stop` | `nexus-stop.sh` | Runs decay inline and starts transcript extraction in the background |
| `SessionStart` | `nexus episode list -n 3 --verbose --hook` | Adds up to three recent episodes from the active project and global scope |
| `SessionStart` | `nexus session-start` | Resets deduplication after clear or compaction so later prompts can receive prior memories again |
| `SessionStart` | `nexus dream --if-due --background` | Starts [background repairs](dreaming.md#when-it-runs) when enabled and due |

Restart Claude Code to load the hooks. Repeating `init` repairs recognized
legacy commands while preserving unrelated commands and matchers. Check
`nexus status` for extraction health and `nexus dream status` for the
maintenance conditions.

If setup fails, correct the reported JSON, directory, or permission problem
and rerun the same command. Nexus stages changes to the Stop script, Claude
settings, and vault configuration before replacing files. If a replacement
fails, Nexus attempts to restore the previous files. Follow any recovery
paths in the error message before retrying. Empty vault directories created
during setup may remain.

---

## Authenticate

Use `nexus auth status` to check the [active source](#resolution-order)
first. Nexus can reuse a Claude Code [gateway helper](#option-c--claude-code-gateway-apikeyhelper).
When no credential is available, background extraction logs a failure in
`~/.nexus/extract.log`. You can still save and recall memories locally.

Extraction sends transcript material to the configured model. Reflection
and model-assisted audit also use that provider. Review [what data each
operation sends](privacy.md).

### Option A — Claude subscription

Stores a subscription token in `~/.nexus/auth.json`.

**Prerequisite:** the `claude` CLI must be installed and signed in (`claude auth status`).

```sh
nexus auth login
```

This runs `claude setup-token`, which opens your browser for approval. Nexus reads the resulting
token automatically — there is nothing to copy or paste:

```
Running `claude setup-token` — approve the request in your browser.

✔ Token stored at /Users/you/.nexus/auth.json (mode 0600)
✔ Active credential: sk-ant-oat01-****

Extraction is now enabled. Verify with `nexus auth status`.
```

The token is long-lived, so this is normally a one-time step.

<details>
<summary>Why it needs a pseudo-terminal</summary>

`claude setup-token` prints the token only when its stdout is a terminal — a deliberate guard
against writing a credential into a pipe or log file. Nexus therefore runs it under `script(1)`,
which gives the command a real pty while still capturing its output. You see the browser prompt
and the session exactly as normal, and Nexus gets the token without asking you to paste it.

On Windows, or anywhere `script(1)` is unavailable, it falls back to a hidden paste prompt.
</details>

**Already have a token?** This form skips the browser flow and needs no terminal at all — use it
in CI, over SSH, or from Claude Code's `!` prompt:

```sh
nexus auth login --token <token>
```

### Option B — API key

Billed as normal API usage. Get a key from [console.anthropic.com](https://console.anthropic.com).

```sh
export ANTHROPIC_API_KEY=sk-ant-api03-...   # add to ~/.zshrc or ~/.bashrc
```

Nothing else to configure — Nexus picks the key up from the environment.

### Option C — Claude Code gateway (`apiKeyHelper`)

When `~/.claude/settings.json` defines an `apiKeyHelper`, Nexus runs it (10 s timeout) and sends
the printed credential as `Authorization: Bearer` to Claude Code's `ANTHROPIC_BASE_URL`. Both the
base URL and the per-tier models (`ANTHROPIC_DEFAULT_HAIKU_MODEL` for extraction, `ANTHROPIC_DEFAULT_SONNET_MODEL` for reflect and audit) come from the process environment, which
hooks inherit from Claude Code, or else from the settings file's `env` block, so terminal runs
resolve the same gateway. `NEXUS_EXTRACT_MODEL` and `NEXUS_REFLECT_MODEL` still override the model.

`nexus auth status` prints the endpoint origin, never the credential.

### Verify

```sh
nexus auth status
```

```
Active source: stored token
Credential:    sk-ant-oat01-****
Sent as:       Authorization: Bearer
Credentials:   configured
```

The command exits with status 1 if credentials are missing. To verify that
the endpoint accepts a minimal model request, run the following check.

```sh
nexus auth status --verify
```

Look for `Verifying against the API... accepted.` After a Claude session,
check `nexus status` and `~/.nexus/extract.log` for extraction failures.

### Rotating or removing credentials

```sh
nexus auth login      # replaces the stored token
nexus auth logout     # deletes ~/.nexus/auth.json
```

`logout` removes the stored token. Environment credentials and a configured
`apiKeyHelper` can still provide access. Check `nexus auth status` again.

### Resolution order

Nexus takes the first credential it finds:

| Order | Source | Sent as |
|---|---|---|
| 1 | `ANTHROPIC_API_KEY` | `x-api-key` |
| 2 | `ANTHROPIC_AUTH_TOKEN` | `Authorization: Bearer` |
| 3 | Claude Code `apiKeyHelper` (to Claude Code's `ANTHROPIC_BASE_URL`) | `Authorization: Bearer` |
| 4 | `~/.nexus/auth.json` (from `nexus auth login`) | `Authorization: Bearer` |

An explicitly exported API key always wins, so a stored subscription token can't silently
redirect billing away from a key you deliberately configured.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| ``The `claude` CLI is not on your PATH`` | Install Claude Code: `npm install -g @anthropic-ai/claude-code` — or use `--token` / an API key. |
| ``nexus auth login`` needs an interactive terminal | Stdin is not a TTY (`!` prompt, pipe, CI). `setup-token` prompts and waits on a browser, so it cannot run there. Run `claude setup-token` in a terminal and pass the result with `--token`, or set `ANTHROPIC_AUTH_TOKEN`. |
| ``Token looks truncated`` | Only part of the token was copied or captured. Copy the whole `sk-ant-…` value. |
| `Token appears to have been pasted twice` | The paste fallback received the token twice. Paste once — Nexus rejects it rather than storing a credential the API will refuse. |
| `Token contains unexpected characters` | The token was copied with surrounding text or a line break. Copy only the `sk-ant-…` value. |
| `status` looks fine but extraction fails | `status` does not call the API by default — run `nexus auth status --verify`. If that reports rejected, the token is revoked or expired; re-run `nexus auth login`. `~/.nexus/extract.log` names the cause (401 vs 429 vs network). |
| Extraction logs `No Anthropic credentials found` | Nothing is configured. Run `nexus auth login`, export `ANTHROPIC_API_KEY`, or configure a Claude Code `apiKeyHelper`. |
| `Claude Code apiKeyHelper failed` | The helper exited non-zero or timed out. Run it by hand (for a Cortex PAT, check the keychain item it reads). |
| Gateway returns 401 with `x-api-key` | Gateways such as Cortex accept the helper credential only as a bearer token; Nexus already sends it that way. Check the PAT has not expired. |
| Gateway returns 403 for a model | The gateway does not provision that model ID. Set `ANTHROPIC_DEFAULT_HAIKU_MODEL` / `ANTHROPIC_DEFAULT_SONNET_MODEL` in Claude Code settings, or `NEXUS_EXTRACT_MODEL`. |

---

## Register the MCP server

Configure a stdio MCP client with command `nexus` and argument `--mcp`.
The [MCP reference](mcp-tools.md) lists the tools and supported fields.
For Claude Code, register the server in the desired project and verify the connection.

```sh
claude mcp add nexus -- nexus --mcp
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
| Move a memory between scopes | `mcp__nexus__move_memory` |
| Replace a memory with a successor | `mcp__nexus__supersede_memory` |
| Report helpful, wrong, or stale information | `mcp__nexus__feedback_memory` |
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
