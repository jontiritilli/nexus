# Memory Management

## Weight lifecycle

Weight is a float between 0.0 and 1.0. It controls how strongly a memory surfaces in search results and whether it auto-injects into every session.

### 1. Initial weight

Set at save time. Default is `0.5`.

```sh
nexus add "Always use integration tests" --type pattern --weight 0.9   # nearly permanent
nexus add "Considering switching to Bun" --type context --weight 0.3   # tentative, prune-eligible
```

### 2. Decay (automatic, passive)

The Stop hook runs `nexus decay` after every Claude turn. Rate: **0.995 per day** compounded. Skips memories touched within the past 20 hours, so most turns are no-ops — only idle periods produce real decay.

| Starting weight | Days to fall below 0.5 (no access) |
|---|---|
| 0.9 | ~80 days |
| 0.7 | ~40 days |
| 0.5 | Already there |

`decision` memories are exempt from decay and never age out.

### 3. Auto-reinforcement (automatic, on access)

When a memory is retrieved after a **48-hour idle gap** and has **≥ 5 prior accesses**, its weight increases by **+0.01**, capped at **0.85**.

Both conditions must hold:
- **48h gap** — filters same-conversation noise; repeated access in a single session counts once
- **≥ 5 prior accesses** — requires an established access history; prevents vacation-return inflation (a large time gap alone is not a relevance signal — everything that surfaces the first session after a long absence would otherwise get a boost)

At the cap, decay and reinforcement roughly balance for memories accessed every other day. A memory that stops surfacing still drifts down via decay. `decision` memories are exempt.

### 4. Manual feedback

```sh
nexus feedback <id> helpful   # weight +0.05 (max 1.0)
nexus feedback <id> wrong     # weight -0.1, confidence -0.2
nexus feedback <id> stale     # confidence -0.3
```

Or via the MCP tool `mcp__nexus__feedback_memory`.

### 5. Prune floor

`nexus prune` removes memories that meet **all three** conditions simultaneously:

| Field | Threshold |
|---|---|
| Days since `last_accessed` | > 90 days |
| `access_count` | = 0 |
| `weight` | < 0.4 |

Any one strong dimension (high weight, recent access, or non-zero access count) keeps a memory alive.

---

## How search ranks results

Keyword search builds a `termScore` from additive boosts across fields, then multiplies by three factors:

**Additive field boosts (per matching search term)**

| Field | Boost | Notes |
|---|---|---|
| Tag (exact match) | +12 | Highest signal — intent is explicit |
| Tag (substring match) | +4 | |
| ID or title | +4 | |
| Type (`type:decision` etc.) | +2 | Only when term matches the type name exactly |
| Body content | +1 per occurrence, cap 3 | Prevents body-stuffing |

**Score multipliers applied to `termScore`**

| Multiplier | Formula | Effect |
|---|---|---|
| Weight | `0.5 + weight` | Range 0.5–1.5× |
| Tier | 1.5× for `project`-tier memories, 1.0× for `global` | Always applied — not conditional on filters |
| Recency | `1 + 1/(days_since_access + 1)` | ~2.0× just accessed, ~1.0× after a year |

**Relevance floor**

After ranking, any result whose `termScore` is below 25% of the top result's `termScore` is dropped. This prevents low-signal tail results from appearing when a strong primary match exists, without suppressing equally-relevant results that happen to score lower due to weight or recency differences.

---

## Context injection

The `UserPromptSubmit` hook runs `nexus context --hook` on every prompt. Injection logic:

1. **Keyword search** — up to 5 results matching the prompt text
2. **Always-on pool** — top 3 memories by weight (≥ 0.7), not already in keyword results
3. **Deduplication** — same memory never appears twice
4. **Total** — typically 6–8 items

`--semantic` adds vector similarity search (enabled by default in the UserPromptSubmit hook). The embed model cold-loads in ~1s on first use and is cached for the process lifetime. The UserPromptSubmit hook has a 30s default timeout with a 10,000 character output cap — semantic injection fits within both limits.

Injection flow:
1. **Keyword pool** — up to 5 memories matching the prompt text, scored by term frequency × weight × tier × recency; filtered to `confidence >= 0.5`
2. **Semantic pool** — up to 5 vector-similarity hits, deduplicated against keyword results, also filtered to `confidence >= 0.5`, ordered by similarity score
3. **High-weight always-on pool** — top 3 memories with `weight >= 0.7`, not already in keyword or semantic results
4. **Deduplication** — same memory never appears twice

---

## Prune vs decay vs extract vs reflect

| Operation | What it does | When to run |
|---|---|---|
| `nexus decay` | Reduces weight by 0.995^days for idle memories | Automatic via Stop hook |
| `nexus extract` | Extracts new memories and episodes from session transcript | Automatic via Stop hook (background) |
| `nexus prune` | Deletes memories below all three thresholds | Manually, every few months |
| `nexus reflect` | Claude-assisted consolidation: merge duplicates, rewrite stale | Manually, when vault feels noisy |

### Reflect batching

`nexus reflect` groups memories by type (so likely-redundant memories land in the same batch), then packs groups into batches with an estimated budget of ~30k tokens per prompt (`content.length / 4`). A type larger than the budget splits into multiple batches, sorted by tags then created date so near-duplicates stay adjacent.

One Claude call runs per batch. The resulting plans are concatenated into a single unified diff shown for review before any changes are applied.

**Truncation handling:** if a batch response ends with `stop_reason: max_tokens`, that batch's plan is discarded and a warning is printed. Other batches still apply. Use `nexus reflect --type <type>` to narrow scope and avoid oversized batches.

**Model:** `nexus reflect` uses `claude-sonnet-4-6` by default. Override with `NEXUS_REFLECT_MODEL=<model>` or `reflectModel` in `~/.nexus/config.json`.

---

## Input validation and sanitization

`weight` and `confidence` are both clamped to the range 0.0–1.0.

The CLI (`--weight`, `--confidence`) rejects non-numeric or out-of-range values at parse time with a clear error — nothing is written. The MCP `save_memory` tool returns a tool error on bad input. As a last line of defense, `saveMemory` in the vault coerces any non-finite value (NaN, Infinity, undefined) to its default (weight: 0.5, confidence: 1.0) before writing to disk.

---

## Confidence

`confidence` (0.0–1.0) signals how certain a memory is. Below 0.5, the memory is excluded from search results entirely.

```sh
nexus add "Considering switching to Bun" --type context --weight 0.3 --confidence 0.4
```

Use low confidence for tentative beliefs. Manual feedback (`helpful`, `wrong`, `stale`) adjusts confidence over time.

Confidence also controls the prune horizon: `horizon = floor(90 * confidence)`. A memory saved with confidence 0.6 ages out in 54 days instead of 90. `decision` memories are exempt.

Auto-extracted memories (`source: extract`) receive confidence scores based on signal strength:

| Signal | Confidence |
|---|---|
| Explicit correction or stated preference | 1.0 |
| Pattern clearly observed or confirmed | 0.8 |
| Inferred from behavior, observed once | 0.6 |
| Tentative or uncertain | 0.5 |
