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
nexus --version   # 1.1.0-rc.1+g<source-revision>[.dirty]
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
| `UserPromptSubmit` | `nexus context --hook --semantic` | Injects relevant memories into every prompt (keyword + vector search) |
| `Stop` | `nexus-stop.sh` | Runs decay inline; extracts memories from transcript in background |
| `SessionStart` | `nexus episode list -n 3 --verbose --hook` | Surfaces recent episodes at session start |

The Stop hook runs `nexus decay` (fast, inline) then `nexus extract --hook` (calls Claude, background). Extract reads the session transcript, identifies new memories and episodes worth saving, deduplicates via vector similarity before writing, and logs results to `~/.nexus/extract.log`.

All hooks are idempotent — re-running `init` skips hooks that are already present.

---

## Authenticate

Nexus calls Claude for two things: extracting memories from transcripts (the Stop hook) and
consolidating them (`nexus reflect`). Both need credentials. **Without this step extraction
silently does nothing** — the Stop hook still runs, but every extraction fails and logs to
`~/.nexus/extract.log`.

If Claude Code already reaches Claude through a gateway with an `apiKeyHelper` (for example
Snowflake Cortex), there is nothing to configure: Nexus reuses that helper. See
[Option C](#option-c--claude-code-gateway-apikeyhelper). Otherwise pick one of the options below.

### Option A — Claude subscription (recommended)

Uses your existing Claude Pro/Max plan. No API key, no API billing.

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

> Anthropic subscription plans are scoped to interactive Claude Code use. Driving automated
> background extraction with a subscription token works, but it is a grayer area than an API
> key. Use Option B if that matters for your setup.

### Option B — API key

Billed as normal API usage. Get a key from [console.anthropic.com](https://console.anthropic.com).

```sh
export ANTHROPIC_API_KEY=sk-ant-api03-...   # add to ~/.zshrc or ~/.bashrc
```

Nothing else to configure — Nexus picks the key up from the environment.

### Option C — Claude Code gateway (`apiKeyHelper`)

When `~/.claude/settings.json` defines an `apiKeyHelper`, Nexus runs it (10 s timeout) and sends
the printed credential as `Authorization: Bearer` to Claude Code's `ANTHROPIC_BASE_URL`. Both the
base URL and the per-tier models (`ANTHROPIC_DEFAULT_HAIKU_MODEL` for extraction,
`ANTHROPIC_DEFAULT_SONNET_MODEL` for reflect and audit) come from the process environment, which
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

Exits non-zero when nothing is configured, so it works in a health check. Note it reports what is
**configured** — it makes no network call, so it cannot distinguish a valid token from a revoked
one. To actually test the credential:

```sh
nexus auth status --verify
```

```
Verifying against the API... accepted.
```

`status` reports what is **configured**, not what the API accepts — it makes no network call. For
an end-to-end check, run an extraction against any transcript and confirm it saves rather than
logging an error:

```sh
nexus extract --transcript ~/.claude/projects/<project>/<session>.jsonl --session-id test
tail -3 ~/.nexus/extract.log
```

### Rotating or removing credentials

```sh
nexus auth login      # replaces the stored token
nexus auth logout     # deletes ~/.nexus/auth.json
```

`logout` only removes the stored token. If `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set
in your environment, that credential still applies — `logout` says so when it detects one.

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
