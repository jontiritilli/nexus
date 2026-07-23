# Visualizer KPIs, Episodes, and Provenance Tracking

Plan for additions to the `nexus viz` browser dashboard and the vault core in `/Users/jon.tiritilli/dev/nexus`: a KPI tab and an Episodes tab (both read-only, ship first in Phase 1) and a provenance subsystem (touches core files, ships second). It is self-contained; do not assume prior context. Read the whole document before starting.

## Environment

- Repo: `/Users/jon.tiritilli/dev/nexus`. Build `pnpm build` (tsc). Tests `pnpm test` (Vitest). Type check `pnpm type-check` (covers `src/` and `migrations/`).
- Live vault (user data, NOT in repo, no git history): `/Users/jon.tiritilli/obsidian/nexus`. At time of writing it holds 92 memories.
- A shell hook pipes Bash output through a compressor called `tok`. For raw output prefix with `tok proxy`. Prefer Read/Grep tools over Bash for reading files.
- The visualizer already exists as of this work block. `nexus viz [--port 7842] [--threshold 0.72]` starts a local HTTP server and opens a dashboard. Files:
  - `src/viz/server.ts`: Node `http` server. Routes: `GET /` (dashboard HTML), `GET /api/data` (recomputes graph from live vault), `PATCH /api/memories/:id` (edit via `updateMemory`), `DELETE /api/memories/:id` (delete via `deleteMemory`).
  - `src/viz/compute.ts`: pulls all vectors from LanceDB in one scan, runs PCA (Gram-matrix power iteration, no dependency), builds the cosine-similarity edge graph, computes degree centrality, assembles `VizData` (`nodes`, `edges`, `metrics`).
  - `src/viz/template.ts`: the entire dashboard as a single self-contained HTML string with inline CSS and JS. D3 v7 loads from CDN. Views: Network Graph (force sim) and Semantic Map (PCA scatter). Sidebar metrics, type filter with an "all" reset row, click-to-inspect detail panel with inline edit, and a deletion queue with shift/cmd-click and "Mark N shown".
- Key core modules: `src/vault.ts` (memory store; `writeMemoryFile`/`sanitizeFrontmatter` are the sanitized write chokepoint; `saveMemory`, `updateMemory`, `deleteMemory`, `applyFeedback`, `touchMemory`, `decayAllMemories`, `readAllMemories`, `parseMemoryFile`, `walkMarkdownFiles`, `listMarkdownFiles` all live here), `src/embeddings.ts` (LanceDB wrapper; `rebuildIndex` drops and recreates the table from Markdown), `src/reflect.ts` (Claude-assisted consolidation; merge/delete/update), `src/extract.ts` (session transcript extraction), `src/metrics.ts` (`readMetrics`, `summarize`, `sparkline` over `~/.nexus/metrics.jsonl`), `src/episodes.ts`.
- HARD RULE: never run destructive commands against the live vault outside the dashboard's own controls. When testing PATCH/DELETE against the live server, restore any value you change.
- HARD RULE: do not commit or push without showing the user a summary first. Branch off `main`; do not commit to `main` directly.

## Design principle: text is the source of truth, the vector store is a rebuildable cache

This principle already holds in Nexus and both phases must preserve it.

- Memory meaning lives in Markdown plus YAML frontmatter. Temporal history will live in a plain JSONL log. Both are portable text: greppable, diffable, git-friendly.
- LanceDB (`_lancedb/`) is a derived cache. Vectors are recomputed from `memoryEmbedText(m)` (tags plus content). `rebuildIndex()` and `nexus index --force` drop the table and rebuild every vector from the Markdown files. You can delete `_lancedb/` and reconstruct it at any time.
- Consequence: to move or back up the system you copy the text (Markdown plus JSONL). `nexus index --force` regenerates all vectors on the far side. `nexus export` / `nexus import` already wrap this. Nothing about a memory's meaning or history is ever trapped inside LanceDB.
- The provenance event log follows the same rule. It is plain JSONL and does NOT get embedded into the vector store. Events are temporal facts, not semantic search targets. If semantic search over provenance is ever wanted, it would be a separate opt-in index built from the log, never the log living inside LanceDB. Out of scope here.

---

## Phase 1: KPI tab + Episodes tab

Read-only. Reuses `metrics.ts`, `episodes.ts`, and existing vault data. Zero core-file changes. Ships first and independently.

### Data sources

1. Vault memories, already assembled in `VizData.nodes` (weight, confidence, access_count, created, last_accessed, type, tier, tags, centrality). The KPI tab needs every field per node; confirm `compute.ts` carries `confidence` and `last_accessed` onto the node (it does as of this writing). No re-fetch needed; the tab renders from the same `state` object the graph uses.
2. Injection token metrics from `src/metrics.ts`. `readMetrics()` reads `~/.nexus/metrics.jsonl` (per-injection records with turn count, token estimate, and the memory IDs injected). Add a server route to expose this to the browser (the browser cannot read the file directly).

### Server: security hardening (do this first, same file)

The existing server sends `Access-Control-Allow-Origin: *` on every response and answers OPTIONS preflights allowing PATCH/DELETE from any origin (`server.ts` `send()` and the OPTIONS branch). The dashboard is served from the same origin as the API, so cross-origin access is never needed — these headers only let arbitrary websites in the user's browser read the entire vault via `GET /api/data`, edit memories (persistent prompt injection into future Claude sessions), or delete them. While adding `/api/metrics`:

1. Remove `Access-Control-Allow-Origin` from `send()` and delete the OPTIONS preflight branch entirely. Same-origin fetches need neither.
2. Add a Host-header check as a DNS-rebinding guard: reject requests whose `Host` is not `localhost:<port>` or `127.0.0.1:<port>` with 403 before routing.
3. Verify with Playwright that the dashboard still works end to end (load, edit, delete) after removal, and that a `curl -H 'Host: evil.example'` request gets 403.

### Server: expose metrics

In `src/viz/server.ts` add `GET /api/metrics`:

- Import `readMetrics` and `summarize` from `../metrics.js`.
- Return `{ summary, records }` as JSON. `summary` is whatever `summarize()` yields (total turns, avg tokens/turn, top injected memory IDs, daily buckets). `records` is the raw array for client-side histogram/trend rendering, or a pre-bucketed daily series if the raw array is large.
- Graceful empty state: if `~/.nexus/metrics.jsonl` does not exist or is empty, return `{ summary: null, records: [] }` with HTTP 200, not an error. The tab must render a "no injection data yet" message rather than breaking.
- Read `metrics.ts` first to match the exact shape of `readMetrics`/`summarize` return values before writing the route. Do not assume field names.

### Frontend: the tab

In `src/viz/template.ts`:

1. Add a third tab button "KPIs" beside "Network Graph" and "Semantic Map". Extend `switchView` to accept `'kpi'` and `renderView` to call a new `renderKpi()`. When the KPI view is active, hide the legend and the "Mark shown" button (they are graph-only), and hide the `#no-vector-warn` element.
2. `renderKpi()` renders into `#viz-container` (clear the SVG first, as the other views do). It builds an HTML panel, not an SVG. Sections:
   - **Complete memory table.** Every memory, sortable by clicking column headers: title, type, tier, weight, confidence, access_count, age (from `created`), last seen (from `last_accessed`), centrality. Default sort by weight descending. Clicking a row selects that node (`selectNode(id)`) so the detail panel opens, keeping the table and the existing inspect flow connected. Rows also expose the same hover mark toggle used in the sidebar so the table doubles as a bulk-deletion surface.
   - **Token usage.** Fetched from `GET /api/metrics` on first render (cache in a module variable so tab switches do not refetch; the Refresh button clears it). Show total injections, average tokens per turn, a daily trend (reuse the Unicode sparkline idea from `metrics.ts` or draw a small inline bar series), and the top token-consuming memories linked back to their nodes. Empty state when `summary` is null.
   - **Distributions.** Weight histogram, access-count histogram, memories-created-over-time, and type/tier breakdown bars. All computed client-side from `state.nodes`. Plain CSS bars are sufficient; no new dependency.
   - **Health flags.** Four counts, each expandable to a list, each list item selectable: stale, low-confidence (confidence < 0.5, matching the search-visibility filter at vault.ts `searchMemories`), orphaned (zero edges in `state.edges`), never-accessed (access_count === 0). "Stale" must mirror `pruneMemories` exactly so the flag means "would be pruned": type !== 'decision' AND weight < 0.4 AND access_count <= 0 AND ageDays > floor(90 × clamp(confidence, 0.1, 1)), where age is measured from `last_accessed || created` (verified against vault.ts `pruneMemories` 2026-07-23 — note the confidence-weighted horizon; a naive "older than 90 days" over-counts). Centralize the numbers as named constants at the top of the script block.
3. Selecting from any KPI list or table row must route through the existing `selectNode`, so the detail panel, ring highlighting, and edit/delete flows all keep working unchanged.
4. **Escaping (XSS).** `renderKpi` interpolates vault-derived strings (titles, tags, IDs) and `~/.nexus/metrics.jsonl`-derived memory IDs into HTML. Memory content can originate from session extraction, i.e. attacker-influenced text, and the dashboard can call destructive APIs — treat every interpolated value as hostile. Route all of it through the existing `escHtml`/`escAttr` helpers in template.ts. Do not copy the existing inline-`onclick` string-concatenation pattern (`onclick="fn('" + id + "')"`) for new rows; use `data-id` attributes plus `addEventListener`, since IDs read from frontmatter (`parseMemoryFile` trusts `d.id`) are not guaranteed quote-free.

### Episodes tab

Episodes (`{vault}/episodes/YYYY-MM/*.md`, see `src/episodes.ts`) are currently invisible outside the CLI. Add a fourth read-only tab. No management actions — `deleteEpisode` exists but is deliberately NOT exposed; episode management stays in the CLI/MCP, keeping this new surface's destructive footprint at zero.

**Server:** add `GET /api/episodes` in `src/viz/server.ts`. Import `listEpisodes` from `../episodes.js`, return the array as JSON sorted by `created` descending server-side — do not rely on file order (`listEpisodes` sorts month directories newest-first but files within a month come back in readdir order). Empty vault → `[]` with HTTP 200.

**Frontend:** in `src/viz/template.ts`, add an "Episodes" tab beside "KPIs" (`switchView('episodes')` → `renderEpisodes()` into `#viz-container`, hiding the same graph-only chrome the KPI tab hides). Layout: reverse-chronological timeline grouped by month header. Per episode:

- Title, date, project chip, tag chips. Collapsed summary expandable per row (render the summary as escaped plain text with preserved line breaks — no Markdown rendering, no new dependency).
- Linked-memory chips from `memoryIds`: if the ID exists in `state.nodes`, a clickable chip routing through `selectNode(id)` (same rule as the KPI tab — all selection goes through `selectNode`); if not, a muted "(not present)" chip. Show "(none linked)" when empty — this will be the common case until Phase 2 wires extraction to pass `memoryIds`, and the tab must look intentional, not broken, in that state.
- Fetch once on first render and cache in a module variable (same pattern as the metrics fetch; Refresh clears both).

**Detail-panel cross-link:** when a memory is selected, show an "Episodes" line in the detail panel listing episodes whose `memoryIds` include it (clicking switches to the Episodes tab scrolled to that episode). Compute client-side from the same cached episodes list, fetching it on demand if the tab has not been opened yet. Render nothing (not an empty section) when no episode references the memory.

**Escaping:** episode `title`, `summary`, `project`, `tags`, and `id` are vault text and follow the same hostile-input rule as everything else — `escHtml`/`escAttr` on every interpolation, `data-id` attributes instead of inline-onclick concatenation.

### Tests / verification (Phase 1)

- `pnpm build` and `pnpm type-check` clean.
- Start the server, drive with the Playwright MCP as in prior verification: navigate, confirm zero console errors, switch to the KPI tab, screenshot. Assert the table row count equals `state.nodes.length`, that column sorting reorders rows, and that the token section shows the empty state on a vault with no `metrics.jsonl` and real numbers on one with it.
- Episodes tab: row count matches the episode files on disk, month grouping is correct, a linked-memory chip selects the node, and the "(none linked)" state renders for episodes without `memory_ids`.
- Security hardening: dashboard load/edit/delete still work with the CORS headers removed; a request with a non-localhost `Host` header gets 403.
- Restore any value touched during verification.

---

## Phase 2: Provenance

Touches `vault.ts`, `reflect.ts`, and adds `src/provenance.ts`. Do not start until Phase 1 is confirmed.

### Scope, fixed by the user's choices

The user selected Origin/trust, Change history, and Derivation graph. Usage lineage was explicitly not selected. That scoping also solves write-volume:

- **No injection logging.** Usage lineage was declined, and injection is the highest-volume event source.
- **No per-tick decay logging.** Decay runs on every Stop hook across all memories, so per-tick logging would be roughly one event per memory per day of pure noise, and it is fully reconstructable from `weight` plus `last_decayed`. Do not log it.
- **Log only meaningful, non-reconstructable events:** `created`, `edited` (manual content/tags/weight/confidence change), `feedback` (helpful/wrong/stale), `reinforced` (the rare idle-gap boost in `touchMemory`), `merged` / `derived`, `deleted`, `pruned` (age-out removal — see the prune note under Wiring; a memory silently disappearing is exactly what the audit trail must capture, and `pruned` vs `deleted` distinguishes age-out from deliberate removal).

### Storage split

Two kinds of data, two homes, chosen deliberately to keep concerns separate:

1. **Frontmatter (intrinsic provenance):** facts that are part of a memory's identity and travel with it. `source` and `session_id` already exist and cover origin. Add `derived_from: string[]` (parent memory IDs a memory was consolidated from). No `origin_episode` field — resolved below; the linkage runs episode → memory instead.
2. **Event log (temporal provenance):** the append-only stream of things that happened to a memory. Lives in `{vault}/_provenance/events.jsonl`. The `_` prefix means `walkMarkdownFiles` (vault.ts) and `listMarkdownFiles` skip it, so the vault scan never ingests it. One global log, not per-memory sidecars.

Store event type plus a minimal delta only. Do NOT store content snapshots; `nexus history <id>` (git) already gives content diffs. The event log's value over git is semantic typing (this was a decay vs a manual edit vs a feedback event), which git diffs cannot express. Keep lines tiny.

### New module: `src/provenance.ts`

```ts
export interface ProvenanceEvent {
  ts: string;            // ISO timestamp
  memory_id: string;
  event: 'created' | 'edited' | 'feedback' | 'reinforced' | 'merged' | 'derived' | 'deleted' | 'pruned';
  // minimal, event-specific delta:
  source?: 'manual' | 'extract';
  session_id?: string;
  fields?: string[];               // for 'edited': which fields changed
  outcome?: 'helpful' | 'wrong' | 'stale'; // for 'feedback'
  from?: number; to?: number;      // for 'reinforced': weight delta
  derived_from?: string[];         // for 'merged'/'derived': parent IDs
}

export async function logEvent(vaultPath: string, event: ProvenanceEvent): Promise<void>;
export async function readEvents(vaultPath: string, opts?: { memoryId?: string }): Promise<ProvenanceEvent[]>;
```

- `logEvent` appends exactly one complete JSON line plus `\n` via `fs.appendFile`. A small single O_APPEND write is atomic on local filesystems even with two writers (Nexus runs as both a long-lived MCP server and per-invocation CLI); these events are far below any practical interleave threshold. It creates `_provenance/` if missing. Serialize the whole event with one `JSON.stringify` call — that also neutralizes newline/log-injection through string fields like `session_id`.
- Call sites use fire-and-forget with `.catch(() => {})`, matching the existing `upsertEmbedding` pattern. Logging must never block or fail a memory operation.
- `readEvents` reads the file, parses line by line, tolerates malformed lines (skip, do not throw), optionally filters by `memoryId`, and sorts by `ts` before returning — file order is not chronological once the backfill has run (backfill writes synthetic events in memory-scan order, possibly after real events exist).

### Wiring into core

Add fire-and-forget `logEvent` calls at these existing chokepoints:

- `saveMemory` (vault.ts): `created` with `source` and `session_id`. Note reflect reuses `saveMemory` with an existing `id` for BOTH its merge path and its update path (reflect.ts apply loop — merges and `plan.updates` alike), so a bare `created`-on-every-save would mislabel those overwrites. Resolve it with an explicit option on `saveMemory` (e.g. `provenance?: 'created' | 'suppress'`, default `'created'`) rather than checking the event log for prior events — a per-save scan of the whole log is O(log size) on the hot path. Reflect passes `'suppress'` and emits its own events: `merged` for merges (below), `edited` with `fields: ['content']` for its update path.
- `updateMemory` (vault.ts): `edited` with the list of changed `fields`. This is the manual-edit path the viz PATCH route uses.
- `applyFeedback` (vault.ts): `feedback` with `outcome`.
- `touchMemory` (vault.ts): `reinforced` with `from`/`to` weight, only inside the existing idle-gap reinforcement branch, never on ordinary access.
- `deleteMemory` (vault.ts): `deleted`.
- `pruneMemories` (vault.ts): `pruned`. Prune does NOT go through `deleteMemory` — it `unlink`s files directly in its age-out loop — so it needs its own `logEvent` call next to the existing `removeEmbedding` fire-and-forget, and only when not `dryRun`.
- `reflect.ts` merge path: after `saveMemory` of the primary, write `derived_from` to the primary's frontmatter and emit a `merged` event listing the sibling IDs. Confirmed merge mechanics: reflect reuses `merge.ids[0]` as the primary and overwrites it in place, then deletes `merge.ids.slice(1)`. So `derived_from` lives on the surviving primary and lists the now-deleted siblings. Those parents no longer exist as memories, so any viz lineage rendering must tolerate dangling parent IDs (expected for an audit trail). Two implementation notes:
  - There is no existing write path for extra frontmatter: `updateMemory`'s patch is limited to content/tags/weight/confidence and `saveMemory` builds its frontmatter from a fixed field list. Extend `saveMemory` with an optional `derived_from?: string[]` param (written into frontmatter and carried through `parseMemoryFile`) rather than doing a raw read-modify-write from reflect.
  - Known pre-existing wart, do not "fix" silently: `saveMemory` with an existing id resets `created`, `access_count`, and `last_accessed` on the survivor. The provenance log becomes the durable record of the original creation (backfill emits it), which is part of why this feature is worth having. Mention it in the memory-management doc.

### Episode linkage (resolved — no `origin_episode`; reverse link instead)

Checked 2026-07-23: in `extract.ts`, memories are saved first and the episode after, with the episode ID generated inside `saveEpisode` — so `origin_episode` is not knowable at memory-write time without restructuring extraction. Do NOT add the field; `source` plus `session_id` satisfy Origin/trust.

Instead, add the reverse link, which is nearly free: `saveEpisode` already accepts a `memoryIds` param (persisted as `memory_ids` frontmatter) but the extract.ts call site does not pass it. Have the save loop in `runExtraction` collect the IDs returned by `saveMemory` and pass them to `saveEpisode`. This gives episode → memory lineage with existing schema support. Deduplicated/skipped memories are naturally excluded. Once this lands, the Phase 1 Episodes tab's linked-memory chips and the detail panel's episode cross-links start populating for new episodes with no further viz work.

### Backfill

Existing memories have no events and the log starts empty. Add a one-time backfill (a small script under `migrations/`, or a `nexus provenance backfill` subcommand) that emits a synthetic `created` event per existing memory using its frontmatter `created` timestamp, `source`, and `session_id`. Idempotent: skip memories that already have a `created` event. This populates the KPI/provenance views on day one. Dry-run first.

### Surfacing in the viz

- Detail panel: a provenance timeline section. Fetch from a new `GET /api/provenance/:id` route (server calls `readEvents({ memoryId })`; the id never touches a filesystem path — events are filtered in memory from the single global log, keep it that way). Render newest-first by `ts`: icon per event type, timestamp, and the minimal delta (for example "weight 0.47 to 0.50", "feedback: helpful", "merged from 2 memories"). Escape every rendered event field (`session_id`, `fields`, `derived_from` IDs) with `escHtml` — same hostile-input rule as the KPI tab.
- Trust indicator: derive from existing data plus the feedback log. `source` (manual outranks extract), `confidence` (already the search-visibility gate at 0.5), and any `feedback` events. This is presentation of existing fields, not a new computation. Show it as a small badge in the detail header.
- Derivation: if `derived_from` is present, list the parent IDs; link to any that still exist as nodes, show the rest as "(consolidated, no longer present)".

### Tests / verification (Phase 2)

- Unit tests in a new `src/provenance.test.ts`: `logEvent` then `readEvents` round-trips; malformed lines are skipped; `readEvents({memoryId})` filters correctly; concurrent appends do not corrupt lines (fire several `logEvent` calls without awaiting, then assert every line parses).
- Vault tests: `updateMemory` emits an `edited` event with the right `fields`; `applyFeedback` emits `feedback`; `deleteMemory` emits `deleted`; `pruneMemories` emits `pruned` for aged-out memories and nothing on `dryRun`; `saveMemory` with `provenance: 'suppress'` emits nothing; decay emits nothing. Because the existing suite does not exercise embeddings, follow the same approach for the log (assert the file contents, or inject a spy).
- Extract test (or manual verification): the episode written after extraction carries the `memory_ids` of the memories saved in that run.
- Confirm `_provenance/` is skipped by `readAllMemories` (add an assertion if not already covered by the `_`-prefix filter test).
- Playwright: provenance timeline renders in the detail panel, empty state before any events, populated after an edit through the UI.

---

## Documentation updates

Both phases must land their doc changes in the same commits as the code, not afterward. Enumerate:

### Phase 1 docs

- `README.md`: extend the "Memory Visualizer" section with the KPI tab (complete memory list, token usage, distributions, health flags) and the Episodes tab (timeline, linked memories).
- `docs/cli.md`: under the "Visualizer" section, document the KPI and Episodes tabs and the new `GET /api/metrics` and `GET /api/episodes` routes in the endpoint notes. Note the server is localhost-only, same-origin (no CORS), and Host-validated.
- `docs/architecture.md`: the Visualizer section (added now in this plan's companion edit) already describes the server and views; add the KPI and Episodes tabs to it, note that token metrics come from `~/.nexus/metrics.jsonl` via `readMetrics` and episodes from `listEpisodes`, and that the Episodes tab is read-only by design (no delete endpoint).

### Phase 2 docs

- `docs/architecture.md`:
  - Add `_provenance/events.jsonl` to the vault-structure tree with a one-line note that it is append-only plain text skipped by the vault scan.
  - Add a "Provenance" subsection: the frontmatter-versus-event-log split, the event types logged (and the two deliberately not logged, injection and per-tick decay, with the reason), and the atomic single-line append concurrency note.
  - Note the episode → memory linkage: extraction now passes saved memory IDs to `saveEpisode` (`memory_ids` frontmatter).
  - Extend the "Vector store" section (or add a "Portability and rebuild" subsection) to state explicitly that the vector store is a rebuildable cache, that `nexus index --force` reconstructs it from text, and that text (Markdown plus JSONL) is the portable source of truth.
  - Add `derived_from` to the memory-file-format frontmatter example.
- `docs/memory-management.md`: add a "Provenance" section describing the event log, what each event means, `derived_from` lineage from reflect, and the trust indicator inputs (source, confidence, feedback).
- `docs/cli.md`: document any new subcommand (`nexus provenance backfill` if that route is chosen) and the `GET /api/provenance/:id` route.
- `README.md`: one line under the visualizer or a short "Provenance" bullet pointing at the architecture and memory-management docs.
- `docs/mcp-tools.md`: only touch if a provenance MCP tool is added (not planned; leave unless scope grows).

### Documentation acceptance

- Every new route, field, event type, and subcommand named in code appears in at least one doc.
- The portability principle is stated once, clearly, in `docs/architecture.md`.
- No doc describes a feature that is not yet built. Phase 2 doc edits ship with Phase 2 code, not before.
