# Memory Management

## Weight lifecycle

Weight ranges from 0.0 to 1.0. It affects keyword ranking and eligibility
for pruning. Use a [core card](#core-card) for standing instructions.

### 1. Initial weight

Set at save time. Default is `0.5`.

```sh
nexus add "Always use integration tests" --type pattern --weight 0.9   # stronger keyword ranking
nexus add "Considering switching to Bun" --type context --weight 0.3   # lower starting weight
```

### 2. Decay (automatic, passive)

The Stop hook runs `nexus decay` after each Claude turn. For each eligible
memory, it multiplies the weight by `0.995 ^ elapsed_days`, with a floor of
0.1. It skips a memory for 20 hours after the last decay or creation.

| Starting weight | Approximate days to reach 0.5 without reinforcement |
|---|---|
| 0.9 | 117 days |
| 0.7 | 67 days |
| 0.5 | Already there |

`decision` memories are exempt from decay and never age out.

### 3. Auto-reinforcement (automatic, on validated use)

Retrieval alone no longer reinforces. When a memory is injected **and every one of its
citations resolves** (a validated use), it records `last_validated` and, after a **48-hour gap
since its previous validation** with **≥ 5 prior accesses**, its weight increases by **+0.01**,
capped at **0.85**. `helpful` feedback, from you or from extraction, also sets `last_validated`
(and adds +0.05 weight).

All conditions must hold:
- **validated** — the injection was confirmed against the code; uncited memories are reinforced only through `helpful` feedback
- **48h gap** — filters same-conversation noise; repeated validation in a single session counts once
- **≥ 5 prior accesses** — requires an established access history; prevents vacation-return inflation (a large time gap alone is not a relevance signal — everything that surfaces the first session after a long absence would otherwise get a boost)

At the cap, decay and reinforcement roughly balance for memories accessed every other day. A memory that stops surfacing still drifts down via decay. `decision` memories are exempt.

### 4. Manual feedback

```sh
nexus feedback <id> helpful   # weight +0.05 (max 1.0)
nexus feedback <id> wrong     # lower trust and mark an active memory contested
nexus feedback <id> stale     # lower trust and archive the memory
```

Or via the MCP tool `mcp__nexus__feedback_memory`.

Wrong and stale feedback no longer deletes the record. Contested and archived
memories remain available for human audit but are excluded from ordinary model
retrieval.

#### Feedback from extraction (validated use)

Being injected is not evidence that a memory helped. After each turn, extraction
also judges the memories that were injected during the turns it processes:

- The context hook records the host `session_id` with each injection in
  `~/.nexus/metrics.jsonl`. Extraction selects that session's injections from
  two minutes before the first new turn to one minute after the last, and shows
  up to 30 of them to the model as `INJECTED MEMORIES`.
- The model may return `feedback` actions (`helpful`, `wrong`, `stale`) for
  those IDs only, each citing transcript turn UUIDs. Uncited verdicts, unknown
  IDs, repeated verdicts, and verdicts on a memory the same plan also updates or
  supersedes are dropped without failing the plan.
- Silence is not a downvote: injected memories the conversation never touched
  get no verdict.
- Verdicts apply through the same path as manual feedback and are recorded in
  provenance with `source: extract`, the session, the evidence, and a
  deterministic `feedback_id`, so a resumed plan never applies a verdict twice.

Injections recorded before this change carry no session ID and are never judged.

### 5. Retroactive audit and migration

Audit analysis creates a JSON plan for reviewing changes before applying them to the vault.

[Audit and Repair](audit-and-repair.md) covers what each detector looks for,
why a finding fired, and how to carry out the repairs the engine refuses to
perform automatically.

```sh
nexus audit analyze --out ./nexus-audit.json
nexus audit verify --top-k 10 --episodes 100
nexus audit plan ./nexus-audit.json
nexus audit review ./nexus-audit.json --approve <action-id> --reject <action-id>
nexus audit review ./nexus-audit.json --approve-safe
nexus audit apply ./nexus-audit.json --dry-run
nexus audit apply ./nexus-audit.json
nexus audit rollback <apply-report-path>
```

The analyzer reports exact and semantic duplicates, duplicate IDs, empty or
malformed files, scope and project aliases, tag cleanup, stale records,
legacy schema upgrades, prose-only supersession, compound memories, missing summaries, and
credential-like content. Every finding includes stable IDs, before/after state,
confidence, evidence, risk, dependencies, and whether human review is required.
Memory bodies are represented by hashes and lengths in the plan rather than
copied wholesale.

All actions begin as `pending`. `--approve-safe` approves only deterministic,
low-risk actions that do not require human review. Duplicate resolution,
deletion, semantic findings, sensitive-content findings, and model-assisted
suggestions always require an explicit decision. Manual findings can be reviewed
or rejected but cannot be silently applied as a mechanical edit.

Apply safety is deliberately strict:

- the plan hash must be valid and its vault fingerprint must still match;
- selected actions must already be approved;
- a verified snapshot of memory Markdown and provenance is written first;
- a journal checkpoints every action and supports restart after interruption;
- other Nexus processes cannot write while apply or rollback holds the migration lock;
- affected embeddings are rebuilt after the final checkpoint;
- linked historical episodes are used for a read-only post-rebuild recall check;
- reapplying a completed plan is a no-op;
- rollback refuses to overwrite any memory or provenance changes made after apply.

Records that still hold the retired `never` policy are handled by the
`policy-migration` action. See
[migrating legacy `never` policies](audit-and-repair.md#migrating-legacy-never-policies).
Neither `audit run` nor `dream` applies it.

Semantic analysis runs locally with the Nexus embedding model. `--no-semantic`
produces a faster deterministic-only plan. `--llm` additionally sends bounded
memory content to the configured Claude model; a local privacy preflight first
excludes non-automatic or non-normal memories and detected credential-like
content. Model suggestions are always manual and review-only.

### 6. Prune floor

`nexus prune` is an explicit hard-delete maintenance command. Prefer the audit
workflow when you want review and rollback. A memory becomes prune-eligible when
its lifecycle-adjusted age horizon has passed and it is not protected:

| State | Eligibility |
|---|---|
| `active` | Older than its horizon and weight below 0.4 |
| `archived` | Older than half its normal horizon |
| `superseded` | Older than one quarter of its normal horizon |
| `contested` | Protected from pruning |
| `decision` type | Protected from pruning |

The base horizon is 90 days multiplied by confidence (minimum 0.1). Evidence references extend it by 50%. Nexus rounds down after applying all multipliers. Age is measured from `last_validated`, the last confirmed use (helpful
feedback or a fully validated citation check), so a memory that keeps being
injected without ever being confirmed still ages out. Legacy memories without
`last_validated` keep aging from `last_accessed`, falling back to `created`;
the `validation-backfill` audit detector seeds `last_validated` from the latest
of helpful feedback, last access, and creation, so the switch changes no
memory's eligibility on the day it is applied. Lifetime
access count is reported for audit purposes but no longer blocks stale handling.
`nexus status` reports the candidate count and last prune/audit-apply runs;
`nexus status --stale-details` explains the exact retention or stale decision
for every memory. The MCP `get_memory` and paginated `list_memories` responses
expose the same read-only explanation alongside lifecycle and provenance data.

---

## How search ranks results

Ranking decides order. MCP search tools then return compact hits by default.
See [compact-first search](mcp-tools.md#compact-first-search).

Keyword search removes common stop words and excludes memories below
0.5 confidence. It adds field scores for each remaining term. A match needs
a structured field hit or enough body matches to score at least two points
(one point for a single-term query). Three multipliers then determine rank.

**Additive field boosts (per matching search term)**

| Field | Boost | Notes |
|---|---|---|
| Tag (exact match) | +12 | Highest signal — intent is explicit |
| Tag (substring match) | +4 | |
| ID or title | +4 | |
| Type (for example `decision`) | +2 | Only when term matches the type name exactly |
| Body content | +1 per occurrence, cap 3 | Prevents body-stuffing |

**Score multipliers applied to `termScore`**

| Multiplier | Formula | Effect |
|---|---|---|
| Weight | `0.5 + weight` | Range 0.5–1.5× |
| Tier | 1.5× for project memories matching the active scope, otherwise 1.0× | Applied during scoped retrieval. A standalone `--project` filter alone does not add the boost. |
| Recency | `1 + 1/(days_since_access + 1)` | ~2.0× just accessed, ~1.0× after a year |

**Relevance floor**

After ranking, any result whose `termScore` is below 25% of the top result's `termScore` is dropped. This prevents low-signal tail results from appearing when a strong primary match exists, without suppressing equally-relevant results that happen to score lower due to weight or recency differences.

---

## Context injection

The `UserPromptSubmit` hook runs `nexus context --hook --semantic`.
It selects eligible memories in global and active project scope using the
first 400 characters of the prompt. Prompts under three characters skip
both searches. Core cards can still appear.

1. **Keyword search** retrieves up to five matches by default in local mode. Nexus applies
   the [prompt relevance floor](#relevance-floor) after keyword ranking.
2. **Semantic search** adds distinct matches in similarity order after
   keyword matches. It requests up to `max(10 × limit, 50)` candidates
   and requires similarity of at least 0.5 in local mode. Both modes require
   confidence of at least 0.5. Multiple chunks
   of a memory collapse to one result. The keyword limit does not cap
   the final number of semantic matches.
3. **Citation and session checks** withhold records whose resolvable
   citations all fail, annotate partial drift, and skip IDs already sent
   to this session.
4. **Rendering** gives active core cards first priority, then processes
   eligible memories in order. The default budget is **2,200 estimated
   tokens**. Nexus estimates conservatively: plain Latin text at 2.5
   characters per token, words with digits (IDs, hashes, versions) at
   about 1.3 and punctuation at about 1.7, and CJK or Hangul at slightly over one token per
   character. Measured against Claude 5 counts, the estimate runs 14 to 19%
   high on English prose and code and never low on the samples tested. Counts
   are labeled as estimates, not model-reported usage. Override it with
   `--budget <tokens>` or `NEXUS_CONTEXT_BUDGET`. Core cards share up to
   40% of the budget. A full memory can use up to 40% if space permits.
   Otherwise Nexus uses its summary if it fits, then skips the record if needed.

### Optional model selection

By default Nexus ranks locally. Set `NEXUS_CONTEXT_SELECTOR=llm` to let the
configured provider choose which eligible memories to include and whether each
appears in full or as its summary, within the same budget. This is opt-in.

Model selection and `--simulate` gather a wider pool. The candidate limit is
the greater of 20 and `--limit`. The weighted keyword floor is the greater
of 3 and 15% of the best score. Semantic matches need a score of at least
0.30, except that the three best semantic hits scoring at least 0.10 are
offered even below that and the model decides. The earlier raw keyword filter, visibility rules, and confidence
checks still apply. If the pool overflows, Nexus reserves 60% of the slots
for keyword hits, fills from semantic rank, then uses spare slots for
remaining keyword hits. A record matching both searches occupies one slot
and carries both scores. The token budget governs final delivery.

The provider receives the query and each candidate's short handle, type,
summary, match signals, and estimated cost for each rendering. The call has
a three-second timeout. On failure, Nexus ranks the wider pool locally and
records the reason. Every delivery writes a record
to `~/.nexus/selections.jsonl` (newest 200 kept, mode 600) with the query,
offered IDs and revisions, delivered forms, and token counts. Metrics carry
the selection ID, mode, fallback reason, selector latency and tokens, and
unused budget.

Only memories rendered into the context block count as accesses in this
flow. Metrics in `~/.nexus/metrics.jsonl` record estimated tokens by source,
summarized and omitted IDs, and skipped repeats. For a read-only preview,
run `nexus inspect-injection "orchard" --semantic`. The preview does not
apply existing session history or add partial citation warnings, so a live
hook can return a different selection.

### Once per session

Nexus stores, for each memory sent to a session, its id, the delivered form (`full`
or `summary`) and the revision it sent. The state lives in
`~/.nexus/sessions/<session id>.json`. A memory is sent once per revision. Nexus
resends a fully delivered core card when its content changes and retries a
partial card on the next prompt. A prompt with no new matches or directives
adds nothing.

- **Corrections.** If a delivered memory changes in place, the next selection sends
  it once more, marked ` (updated; replaces earlier text)`. The revision comes from
  the memory's type, summary and content. Access counters, timestamps and decay
  never trigger a resend.
- **Summary to full.** A memory delivered as a summary is offered again on later
  turns. When the selection renders it in full, Nexus sends it once, marked
  ` (full text; replaces earlier summary)`. A delivered full text is never
  downgraded to a summary.
- **Earlier text stays.** Nexus cannot remove text already in the conversation. The
  marker tells the model that the new text replaces the old.
- **Budget.** Only items that fit in the block count as delivered. An item left out
  for budget stays eligible on the next turn.
- **Legacy state.** A state file from an earlier version holds ids only. Each such
  id is refreshed once under the normal token budget, with no separate cap.
- **Concurrent hooks.** Each session has a lock file (`<session id>.json.lock`) in the
  session directory. Saves merge with the file on disk and ids are combined. For the
  same revision, full text beats a summary. A newer revision replaces the stored
  entry, even when it was delivered as a summary, so the correction is not sent
  again. A stale lock is recovered, so a crashed hook does not block the session.
- A session's record is cleared when its context is dropped. The SessionStart hook
  `nexus session-start` clears it on `clear`, `compact`, or any source it does not recognise. It keeps
  the record on `resume`, `startup`, and `fork`. A wrong guess costs a repeated memory, never a missing one.
- Memories a session holds but did not receive again are recorded in the injection metrics as
  `carriedIds`, so extraction still judges them on later turns.
- A memory counts as accessed once per session, when it is actually sent.
- `nexus context --no-dedupe` or `NEXUS_INJECT_DEDUPE=off` disables repeat suppression. Manual
  `nexus context "query"` calls have no session and are never deduplicated.
- Records of sessions untouched for 14 days are deleted.

### Relevance floor

In local mode, keyword matches are dropped when they score below 8, or below 40% of the best match for that prompt,
whichever is higher. On the live vault a precise prompt scores its best matches 40 to 60 and a vague
one 3 to 20, so the floor removes the weak tail and leaves the strong head. Override with
`NEXUS_CONTEXT_MIN_SCORE` and `NEXUS_CONTEXT_RELATIVE_SCORE` (a number from 0 to 1).

### Core card

A core card is a short list of standing directives injected first, ahead of all
retrieved memories, once per session. There is one card per scope: `{vault}/_cards/global.md` and
`{vault}/_cards/projects/<project>.md`. Cards live outside the memory tree, so they are never
retrieved, decayed, or pruned as memories.

```markdown
---
scope: global
status: active        # draft cards are never injected
updated: 2026-11-13T00:00:00.000Z
---
- PREFERENCE: Never commit without explicit user approval.
- INSTRUCTION: When editing .xlsx files, never save in place.
- TRAIT: Writing voice: direct, short sentences.
```

Only lines prefixed `INSTRUCTION:`, `PREFERENCE:`, or `TRAIT:` count, up to 40, each at most 200
characters. The card uses at most 40% of the injection budget, leaving room for query-relevant memories from keyword or semantic search.

```sh
nexus card seed [--project <id>]          # preview a draft from the strongest directive memories
nexus card seed [--project <id>] --write  # save it as a draft (never replaces an active card)
nexus card approve [--project <id>]       # activate after reviewing and editing the file
nexus card show [--project <id>]
```

Seeding takes active, automatically injectable preferences, style notes, and directive-shaped
patterns (starting with "Always", "Never", "When", "Use", ...) for the scope, by weight, skips
near-duplicates, and stops at 20 lines.

### Code citations

A memory can cite the code it describes:

```yaml
citations:
  - file: src/audit-plan.ts      # relative to the project repo root; absolute or ~/ for global memories
    line_start: 216              # optional; line_end too
    symbol: fingerprintVault     # optional; must still appear in the file
```

Project roots are the directories under `~/dev` (override with `NEXUS_DEV_ROOT`) whose normalized
name matches the memory's `canonical_project_id`. Before injection each cited file must exist, have
at least `line_end` (or `line_start`) lines, and still contain `symbol`:

| Result | Effect |
|---|---|
| all resolvable citations pass | injected normally |
| some fail (drift) | injected with `(cited code changed; verify)` |
| every resolvable citation fails | withheld from injection and recorded as `citationBlocked` in metrics |
| none resolvable (unknown project root) | injected normally; nothing to check |

Nothing is archived or deleted by a failed check. `nexus status` counts cited memories by result,
and `nexus audit run` reports drifted and withheld ones as `citation-invalid` findings.

Citations come from three places: `save_memory` / `update_memory` (`citations` argument),
extraction (only paths and symbols that resolve when the memory is written), and the
`citation-backfill` audit detector, which cites stable paths a memory already mentions. Build
output, dependencies, logs, archives, and `.env` files are never cited automatically.

---

## Prune vs decay vs extract vs reflect

| Operation | What it does | When to run |
|---|---|---|
| `nexus decay` | Reduces weight by 0.995^days for idle memories | Automatic via Stop hook |
| `nexus extract` | Extracts new memories and episodes from session transcript | Automatic via Stop hook (background) |
| `nexus prune` | Permanently deletes eligible memories | After checking [retention decisions](#6-prune-floor) |
| `nexus reflect` | Claude-assisted consolidation: merge duplicates, rewrite unclear text, contest outdated or conflicting records. Applies without a prompt | Manually, when vault feels noisy. Also runs in the [dream pass](dreaming.md) |

### Reflect batching

`nexus reflect` groups memories by type (so likely-redundant memories land in the same batch), then packs groups into batches with an estimated budget of ~30k tokens per prompt (`content.length / 4`). A type larger than the budget splits into multiple batches, sorted by tags then created date so near-duplicates stay adjacent.

One Claude call runs per batch. The plans are validated and applied without a y/N prompt. Use `nexus reflect --dry-run` to preview the plan first. Every merge is journaled and keeps a before-image, so it can be rolled back (see [Autonomous lifecycle](#autonomous-lifecycle)).

**Truncation handling:** if a batch response ends with `stop_reason: max_tokens`, that batch's plan is discarded and a warning is printed. Other batches still apply. Use `nexus reflect --type <type>` to narrow scope and avoid oversized batches.

Reflection uses `NEXUS_REFLECT_MODEL`, then the configured `ANTHROPIC_DEFAULT_HAIKU_MODEL`, then `claude-haiku-4-5`. Audit semantic analysis uses the same Haiku default. Set `NEXUS_REFLECT_MODEL` to a Sonnet model if reflect quality drops.

---

## Autonomous lifecycle

Extraction, the MCP write tools, and `reflect` change memory through one module, `src/lifecycle.ts`. It applies one rule set, writes one journal (`_provenance/lifecycle.jsonl`), and gives one recovery path. No change waits for approval. See the [decision record](decisions/n7-lifecycle.md) and the [work plan](plans/n7-work-plan.md).

| Operation | Rule |
|---|---|
| Create | Refuses a claim that has a tombstone, unless the write is the user's own or an explicit statement newer than the delete. An exact restatement from another session reuses the record. |
| Update | Corrects the record in place. The ID, title, and unrelated details survive. |
| Merge | Combines complementary records of the same type, tier, and project. Keeps the strictest `injection_policy` and `sensitivity`, and unions evidence and citations. |
| Supersede | Keeps the predecessor as history and links the successor. |
| Delete | Needs disproof: an explicit user retraction or a higher-trust record that contradicts it. Model judgment alone marks the record `contested`. |

Each op has a stable ID. A retry whose effect is already in place does nothing. If a record changed after the op was proposed, the op is dropped and proposed again on the next pass.

### Tombstones and before-images

A delete writes a tombstone and a full before-image under `_provenance/`, outside the scanned vault. The tombstone holds the claim hash, scope, reason, evidence references, and time. An older transcript cannot restore the claim. A direct user write, or an `explicit` write observed after the delete, clears the tombstone. Existing vaults need no rewrite, and old bare `deleted` events create no tombstones.

The before-image is kept for 30 days. Set `lifecycle.removedRetentionDays` in the config to change that. After that only the hash remains, and the reason and evidence are scrubbed. The dream pass purges expired images and finishes or abandons deletes that a crash interrupted. A merge removes its siblings with a before-image but no tombstone, because the claim lives on in the merged record.

Rollback is a library function, `rollbackLifecycleOp(opId)`. It restores the before-image and the vector entries. A merge rolls back to the primary and every sibling. There is no CLI command for it yet.

### Retraction

An extraction `retract` action either deletes a record or rewrites it in place without one bad claim, keeping the ID. Both need the same disproof. Without it the record becomes `contested` and its text is untouched. Extraction treats a retraction as the user's own only when a cited turn is a user turn. `delete_memory` is always the user's own.

### Conflicts and contested records

`resolveConflict` picks a winner in this order:

1. **Scope.** A project record overrides a global record on the same subject inside that project. It is not a conflict, and neither record changes status. Two different projects never meet. Subjects match on type and title, and a record with no title is never overridden.
2. **Trust.** A user write (MCP or CLI), then extracted `explicit`, then `deductive`, then `inductive`, then records with no known basis.
3. **Dates.** Within a rank, the later `valid_from`, then the later `observed_at`.
4. **Otherwise** the conflict has no winner. Reflect flags the pair: both records stay `active` and the pair is journaled as a `flag` entry (see [Dreaming](dreaming.md#what-a-run-looks-like)). A conflict that arrives through a supersession on a true tie still contests both records.

A flag adds no frontmatter field, and the journal entry is the only record of it. A repeat pass over the same pair and reason writes no second entry.

A contested record carries a `contested_reason` (up to 500 characters). It is withheld from automatic injection and from default search. New evidence on the same subject or a feedback event re-evaluates it. Records already contested before N7 have no reason, which is valid.

### Corroboration

Corroboration is derived from provenance and never stored. Each distinct `session_id`, or distinct harness when an event has no session, that stated the fact counts as one source. Each source beyond the first adds 0.1 confidence, for at most two extra sources. A repeat statement records a `restated` event. Retrieval, repeat injection, feedback, and deletes never count.

### Open question

An MCP write with `level: deductive` ranks as a user write, because the trust order treats every MCP or CLI write as the user's own. This is undecided. The N7 harness scenario 06 (trust order) fails because of it. See the [work plan](plans/n7-work-plan.md#open-question).

---

## Input validation and sanitization

`weight` and `confidence` are both clamped to the range 0.0–1.0.

The CLI (`--weight`, `--confidence`) rejects non-numeric or out-of-range values at parse time with a clear error — nothing is written. The MCP `save_memory` tool returns a tool error on bad input. As a last line of defense, `saveMemory` in the vault coerces any non-finite value (NaN, Infinity, undefined) to its default (weight: 0.5, confidence: 1.0) before writing to disk.

### Write-time guards

Memories are injected into model context, so content that must never reach a prompt is
rejected before it is written. `saveMemory`, content updates (`update_memory`, `nexus edit`,
reflection, audit repairs), and `nexus import` all apply the same checks:

| Rejected | Examples |
|---|---|
| Credentials | private-key blocks, `password = …` style assignments, Anthropic/API secret keys, GitHub, AWS, and Slack tokens, JSON Web Tokens, `Bearer …` values |
| Model-control tokens | `<\|im_start\|>`-style special tokens, `[INST]`/`<<SYS>>`, `Human:`/`Assistant:` turn markers at line start, harness tags such as `<system-reminder>` |

A rejected save writes nothing and returns `Memory content rejected: contains …`. Describe the
value instead of including it ("the PAT is in the keychain item X"); markers can be named without
their delimiters. Extraction skips a rejected memory and continues; import reports it as an error
and copies the rest. The audit's `sensitive-content` detector uses the same patterns to find
anything stored before the guards existed. It marks a hit `restricted` with
`on_request`, so the body stays agent-retrievable until you remove the credential.
See [privacy](privacy.md#legacy-never-and-fail-closed-behavior).

### Near-duplicate check on `save_memory`

Before saving, `save_memory` looks for existing memories in the same scope with similarity
≥ 0.9 (the threshold extraction uses). If any exist, it saves nothing and lists them with their
IDs, similarity, and summary, so the caller can `update_memory` or `supersede_memory` instead.
Pass `allow_duplicate: true` to save anyway. Without a vector index the check is skipped.

---

## Derivation levels

A memory can record how it was derived, alongside `derived_from` (the IDs it came from):

| `level` | Meaning | Sources |
|---|---|---|
| `explicit` | stated directly by the user or the conversation | optional |
| `deductive` | follows from specific premises | the premises |
| `inductive` | a generalization (a tendency or preference seen repeatedly) | at least 2 |

Absent means unknown, which is how all memories from before levels existed stay. An inductive
memory's confidence is capped by its support: 0.7 with two sources, +0.1 per additional source,
at most 0.9. Saves and updates that would leave an inductive memory with fewer than two sources
are rejected. Extraction may propose a level and `derived_from` using candidate IDs only; unknown
IDs are dropped, and a generalization left with one source is recorded as deductive.

When a source of a `deductive` or `inductive` memory is deleted, superseded, or archived, the
`derivation-orphan` audit finding asks for review. Nothing cascades. Lineage-only links (no level
or `explicit`, such as successors of a split) are not dependencies and are not flagged.

## Codex transcripts

Extraction reads Codex rollouts (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<session id>.jsonl`)
as well as Claude Code transcripts. User and assistant `response_item` messages become turns, with
the message `id` as the evidence turn ID; developer messages and the instructions or environment
blocks Codex injects as user messages are skipped. When a Codex Stop event omits
`transcript_path`, `nexus extract --hook` locates the rollout by `session_id`.

## Writer attribution

Each memory records who wrote it, as `<harness>:<channel>`:

| Field | Set by | Examples |
|---|---|---|
| `observer` | the create | `claude-code:mcp`, `codex:mcp`, `claude-code:extract`, `codex:extract`, `nexus:cli` |
| `updated_by` | the latest update | the same, plus `nexus:reflect` and `nexus:audit` |

The MCP harness comes from the client's `clientInfo.name` at connection time; extraction tells
Claude Code and Codex transcripts apart by their record shapes. Provenance `created` and
`edited` events carry the same value. Memories written before attribution have neither field.
MCP gives the server no way to tell a subagent from the root agent, so writes cannot be limited
to root agents; attribution records the harness only.

## Confidence

`confidence` (0.0–1.0) signals how certain a memory is. Below 0.5, the memory is excluded from search results entirely.

```sh
nexus add "Considering switching to Bun" --type context --weight 0.3 --confidence 0.4
```

Use low confidence for tentative beliefs. Manual feedback (`helpful`, `wrong`, `stale`) adjusts confidence over time.

Confidence affects [prune eligibility](#6-prune-floor). An active memory with confidence 0.6 and no evidence references has a default horizon of 54 days. Its weight must also be below 0.4 to qualify.

Auto-extracted memories (`source: extract`) receive confidence scores based on signal strength:

| Signal | Confidence |
|---|---|
| Explicit correction or stated preference | 1.0 |
| Pattern clearly observed or confirmed | 0.8 |
| Inferred from behavior, observed once | 0.6 |
| Tentative or uncertain | 0.5 |
