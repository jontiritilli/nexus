# MCP tools

Run `nexus --mcp` as a stdio server in an MCP client. The client can list all
13 tools and their input schemas. For Claude Code, see [registration](installation.md#register-the-mcp-server).
A tool name may include a client prefix such as `mcp__nexus__`.

## Memory tools

| Tool | Required inputs | Behavior and optional inputs |
|---|---|---|
| `save_memory` | `content`, `type` | Create a memory with a generated UUID. Refused if the claim was deleted earlier and has a tombstone, unless this write is the user's own. Supports `tier`, `project`, `title`, `allow_duplicate`, and the [shared fields](#shared-fields). |
| `update_memory` | `id` and at least one change | Replace `content`, patch shared fields or set `status` to `active`, `contested`, or `archived`. Preserves the ID, creation date, and access history. Journaled through the lifecycle module. |
| `move_memory` | `id` | Change `type`, `tier`, `project`, or `canonical_project_id` with the same identity. Include `project` when setting `tier` to `project`. |
| `supersede_memory` | `predecessor_id`, `successor_id` | Retire the predecessor and link it to an existing active replacement in the same scope. Optional `evidence_refs` and `session_id`. Repeating the same link is safe. Journaled, and the predecessor stays as history. |
| `search_memories` | `query` | Keyword matches, compact by default (ID, title, summary, metadata). Accepts `type`, `tier`, `project`, `limit` (default 5), and `include_content` (default `false`). |
| `similar_memories` | `query` | Semantic matches via local embeddings, compact by default. Accepts the same filters and `include_content`. The default limit is 5, clamped to 1 to 25. |
| `get_memory` | `id` | Return the body, metadata, and provenance summary without changing access history. Use it to read the bodies you need after a compact search. |
| `list_memories` | None | Page through metadata, summaries, and stale-handling reasons. Optional `type`, `tier`, `project`, `tags`, `limit` (default 10), and `cursor`. |
| `feedback_memory` | `id`, `outcome` | `helpful` reinforces and validates the memory. `wrong` lowers trust and contests an active record. `stale` lowers confidence and archives active or contested records. |
| `delete_memory` | `id` | Delete the memory file and remove its vector entries. Optional `reason`, recorded in the lifecycle journal (default: `deleted by the user through delete_memory`). The call writes a tombstone so an older transcript cannot restore the claim, and keeps a before-image for 30 days for rollback. See [tombstones](memory-management.md#tombstones-and-before-images). |

Writes from these tools count as user writes in the [trust order](memory-management.md#conflicts-and-contested-records). Contested records are withheld from search and similarity results.

Search, similarity, list, and direct reads all use request visibility. Both
searches require confidence of at least 0.5. An agent can access personal
records through these calls with no confirmation step. See
[privacy and visibility](privacy.md).

### Compact-first search

`search_memories` and `similar_memories` return compact hits by default. A
title lookup loads one summary, not every matching body. To read bodies:

- Call `get_memory` with the ID of each hit you need. This does not change
  access history.
- Or set `include_content: true` to restore full bodies in the search response.

`similar_memories` counts a hit as an access only when a body is delivered.
`search_memories` does not change access history. Existing clients that
expect bodies in search results must pass `include_content: true`.
Scope and lifecycle checks are identical across search, similar, list, get, and
near-duplicate suggestions.

## Shared fields

| Input | Format and meaning |
|---|---|
| `tags`, `evidence_refs`, `derived_from` | Arrays of strings. Supply the entire replacement list on update. Evidence identifies sources such as transcript turns. Derivation links use memory IDs. |
| `summary` | Short retrieval text. Supply an updated summary if a correction changes a manually written one. |
| `weight`, `confidence` | Numbers from 0 to 1. Defaults are 0.5 and 1.0 respectively. |
| `sensitivity` | `normal`, `personal`, `confidential`, or `restricted`. |
| `injection_policy` | `automatic` or `on_request`. `never` is retired and rejected on write. Set policy explicitly when changing the visibility of an existing record. |
| `observed_at`, `valid_from`, `expires_at` | Timestamp strings. Validity begins at `valid_from` and ends just before `expires_at`. An empty string on update clears either validity boundary. |
| `citations` | Array of objects with `file` and optionally `line_start`, `line_end`, `symbol`, `commit`. Use one-based lines and project-relative paths, or absolute or `~/` paths for global memories. Send `[]` to clear. |
| `level` | `explicit`, `deductive`, or `inductive`. Induction requires at least two source IDs and caps confidence based on their count. |

## Content format

Pass the memory body as one plain string. For example, call `save_memory` with
the following arguments.

```json
{
  "content": "Run integration tests against a temporary vault.",
  "type": "pattern",
  "tier": "project",
  "project": "nexus",
  "tags": ["testing"],
  "level": "explicit"
}
```

Omitting `tier` saves globally. A project-tier save requires `project`.
The optional `title` influences the filename. Use the returned UUID for later calls.

Check the save response. A near duplicate can return `Not saved` with candidate
IDs, scores, and summaries in a normal text response. The threshold is 0.9.
A project check can also match a global memory. Update the matching record
or use `allow_duplicate: true` for a distinct fact. Without a working index,
the duplicate check can be skipped.

## Type mapping

Nexus accepts `preference`, `pattern`, `context`, `style`, and `decision`.
Translate these common harness labels before calling Nexus.

| Harness type | Nexus type |
|---|---|
| `feedback` | `preference` |
| `user`, `project`, `reference` | `context` |

## Episode tools

| Tool | Required inputs | Behavior and optional inputs |
|---|---|---|
| `save_episode` | `title`, `summary` | Record work under `episodes/YYYY-MM/`. Optional `project`, `tags`, and `memory_ids`. The last two fields are arrays of strings. |
| `list_episodes` | None | Return recent episodes with summaries and linked IDs. Optional `project`, `tags`, `year_month` (`YYYY-MM`), `limit` (default 5), and `cursor`. |
| `delete_episode` | `id` | Delete an episode by its `ep-...` ID. Linked memories retain their own lifecycle. |

Both list tools accept pages of 1–100 items. Return the opaque next cursor to
the same tool with the same filters. Creation time and canonical ID determine
the order, so newer records added between pages do not repeat earlier results.
Malformed cursors and mismatched filters produce an error.
