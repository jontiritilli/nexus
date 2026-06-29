# MCP Tools

Available to Claude Code (and any MCP client) once registered with `claude mcp add nexus -- nexus --mcp`.

## Memory tools

| Tool | Description |
|---|---|
| `save_memory` | Save a memory. Accepts `content`, `type`, `tier`, `project`, `tags`, `weight`, `confidence`, `title`. |
| `update_memory` | Patch an existing memory in place. Accepts `id` + any of `content`, `tags`, `weight`, `confidence`. Preserves `id`, `created`, and access history. Type and tier cannot be changed. |
| `search_memories` | Keyword search. Optional `type`, `tier`, `project`, `limit` filters. |
| `similar_memories` | Semantic vector search using local embeddings. Optional `type`, `tier`, `project`, `limit`. |
| `get_memory` | Fetch a memory by ID. Uses LanceDB fast path (O(1) via filePath) before falling back to vault scan. |
| `list_memories` | List all memories. Optional `type`, `tier`, `project`, `tags` filters. |
| `delete_memory` | Remove a memory by ID. Deletes the Markdown file and removes the vector record. |
| `feedback_memory` | Apply feedback: `helpful` (+weight), `wrong` (-weight/-confidence), `stale` (-confidence). |

## Episode tools

| Tool | Description |
|---|---|
| `save_episode` | Record a work episode. Accepts `title`, `summary`, `project`, `tags`, `memory_ids`. |
| `list_episodes` | List recent episodes. Optional `project`, `tags`, `limit`, `year_month` filters. |
| `delete_episode` | Remove an episode by ID (e.g. `ep-2026-06-...`). Episodes live in a separate `episodes/YYYY-MM/` namespace — use this tool, not `delete_memory`. |

---

## Content format

Always pass `content` as a plain text string:

```
// correct
content: "Prefer vitest over jest for unit tests."

// wrong — do not wrap in array or message objects
content: [{"text": "...", "type": "text"}]
```

---

## Type mapping

The Claude Code harness uses different type names in its auto-memory instructions. Always map to Nexus types:

| Harness type | Nexus type |
|---|---|
| `feedback` | `preference` |
| `user` | `context` |
| `project` | `context` |
| `reference` | `context` |
