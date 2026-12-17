# Privacy and visibility

Nexus stores Markdown on disk. The injection policy controls which memories
Nexus returns to an agent. Local tools and files give the vault owner broader
access. A client that receives text can include it in its own model requests.

## Who can read a memory?

| `injection_policy` | Default for `sensitivity` | Automatic prompt context | MCP search, list, or get | Local CLI owner reads |
|---|---|---|---|---|
| `automatic` | `normal` | Eligible | Eligible | Eligible |
| `on_request` | `personal`, `confidential`, `restricted` | Excluded | Eligible | Eligible |

There are two policies. The old `never` policy is retired. An agent can
deliberately retrieve any active record without asking the user first. Only
`automatic` records enter prompts on their own. Sensitivity is a label.
It does not hide a record from an agent. Choose `automatic` or `on_request`
by whether a fact should appear without being asked for.

A caller can supply a policy explicitly. That value takes precedence over
the sensitivity default. Changing `sensitivity` on an existing record can
leave an earlier policy in place. When reclassifying a record, set both
fields in the same `update_memory` call.

Automatic injection, MCP reads, and ordinary CLI searches require active
records within their validity window. The hook uses global records and the
current project. An unfiltered MCP search can span projects. A call from the
agent itself counts as a request, so an `on_request` memory can appear without
a separate user prompt, and Nexus does not ask for confirmation. Keyword and
semantic MCP searches return compact hits by default: ID, title, summary,
metadata, and match signals. Pass `include_content: true` or call `get_memory`
to read a body. List results include summaries, tags, and evidence references.

Use `nexus list --all` for an inventory including inactive records. Use
`nexus get <id>` for the original body. The visualizer reads the entire
vault, including inactive records and every injection policy.

### Legacy `never` and fail-closed behavior

- A record that still holds `never` reads as `on_request`. Nexus does not
  rewrite the file on read. [Migrate](audit-and-repair.md#migrating-legacy-never-policies)
  to make the change permanent.
- An unreadable or unknown policy value also reads as `on_request`. It never
  enters automatic prompts. Before this change a malformed policy hid a
  record from agents. Now an agent can read it.
- An unknown `sensitivity` still resolves to `restricted`.
- Writes that pass `never` are rejected. The error names `on_request`.
- Extraction and dream cannot move a record from `on_request` to `automatic`.
  Only an explicit update or a reviewed audit action can.

The migration maps every `never` record to `on_request`, `restricted` records
included. This widens what an agent can read. The preview lists `restricted`
records separately so you can review them before applying.

The credential audit (`sensitive-content`) sets `restricted` and `on_request`.
It stays review-required. Its text states that the body is agent-retrievable,
because a flagged record is no longer hidden from agents. Removing or redacting
the credential is the fix, not the policy.

## What reaches a model?

| Path | Data flow |
|---|---|
| Prompt hook | Nexus ranks locally and sends active card lines, selected bodies or summaries, and any citation warnings to the client. |
| Prompt hook with `NEXUS_CONTEXT_SELECTOR=llm` or inspection with `--simulate` | The provider receives the query plus short handles, types, summaries, match signals, and token costs for the [wider candidate pool](memory-management.md#optional-model-selection). Summaries can contain personal details even when omitted from final delivery. The call times out after three seconds and falls back to local ranking. With `--semantic`, an earlier call sends the prompt alone to the same provider to restate it as search phrases. It carries no vault content and times out after two seconds. `NEXUS_QUERY_REWRITE=off` disables it. |
| Session start | The episode hook sends titles, dates, projects, tags, and complete summaries for recent unscoped and matching project episodes. |
| Stop hook or `nexus extract` | The configured Claude endpoint receives new conversation turns, selected automatic memory excerpts with metadata, and feedback targets from the session. The feedback lookup reads previously injected IDs directly, so later policy changes may still leave their text in a feedback request. |
| `nexus reflect` | Claude receives batches of automatic memories grouped by type and scope. `--dry-run` still calls the model. `--verbose` prints the model's replies. |
| `nexus audit analyze --llm` | Claude receives bounded excerpts and metadata for normal, automatic records that pass local screening. This audit can include inactive records. The default analysis and dreaming use local checks. |
| `nexus auth status --verify` | Sends a short credential test prompt to the configured endpoint. |

Core cards and episodes have their own text. A linked memory's policy does
not propagate to those copies. Review card lines and episode summaries when
changing what an agent should see. Material already present in a transcript
can also reach extraction as conversation text.

## Local files and network access

- **Embeddings.** Model files download from Hugging Face on first use and are cached under `~/.nexus/models/`. Vector computation runs locally. The rebuildable index under `_lancedb/` covers all policies and includes record metadata.
- **Authentication.** Nexus can execute Claude Code's configured `apiKeyHelper` during credential lookup. Check the source and gateway with `nexus auth status`. [Credential resolution](installation.md#resolution-order)
- **Dashboard.** `nexus viz` serves vault data on loopback and loads the D3 JavaScript library from jsDelivr. The local dashboard supports edits and deletions.
- **Exports and history.** `nexus export` copies memory and episode Markdown, including inactive and restricted records. Snapshots, existing exports, transcripts, and Git history can retain earlier values after a live record changes.
- **Operations.** The vault's `_migrations/` and `_provenance/` directories contain plans, snapshots, journals, reports, or change history. Injection metrics under `~/.nexus/` can include session and memory IDs. `~/.nexus/selections.jsonl` (mode 600) keeps the newest 200 delivery records with the prompt query, memory IDs, revisions, and token counts, but no memory bodies. Review these artifacts before sharing diagnostics.

See [MCP tools](mcp-tools.md) for exact inputs and
[context injection](memory-management.md#context-injection) for ranking and session behavior.
