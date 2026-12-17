# Nexus Memory-System Upgrades

Status: P0 through P4 merged (P3 and P4 delivered in PR #22). Earlier milestone notes capture progress at the time. See the [plan index](index.md) for follow-up work.
Owner: Nexus maintainers
Started: 2026-09-08
Branch: `codex/nexus-memory-p3-retrieval`
Base: `main` at `c16f0fa` (P2 PR #21 merged)

This is the living plan for improving how Nexus captures, represents, repairs,
retrieves, and explains durable memories. Update this document as decisions are
made and in the same commits that change phase status or acceptance evidence.

## Objective

Make Nexus memory trustworthy over time:

- new sessions should produce fewer duplicates and better updates;
- existing memories should be repairable without destructive, opaque rewrites;
- project, lifecycle, temporal, and sensitivity boundaries should be explicit;
- retrieval should favor concise, active, well-supported memories;
- every build and migration should be identifiable, testable, and reversible.

## Current baseline

P0 memory integrity merged in PRs #18 and #19. P1 prospective quality merged
in PR #20. Together they established:

- side-effect-free inspection and search;
- access tracking only for memories actually injected into context;
- atomic Markdown replacement and cross-process mutation locks;
- safe in-place reflection with identity and provenance preservation;
- reflection validation and project/type-scoped batches;
- active-project isolation for context and SessionStart episodes;
- deterministic episode sorting before limits;
- test isolation from live hooks, metrics, and vault state.
- backward-compatible schema-v2 lifecycle, temporal, evidence, sensitivity,
  and injection-policy metadata;
- dedicated memory move and two-sided supersession operations;
- lifecycle-aware retrieval, feedback, reflection, extraction, and staleness;
- evidence-grounded, idempotent create/update/supersede/ignore extraction.

`~/.local/bin/nexus` currently points to this repository's `dist` directory, so
rebuilding here affects subsequent local hook and MCP processes.

### Known baseline gaps

- Existing records can still need schema materialization, deduplication,
  atomization, scope repair, or structured supersession through a controlled
  reviewed backfill.
- Older indexes still use one vector per memory until rebuilt; current builds
  preserve long-body coverage with deterministic chunks.
- Retrieval/extraction metrics still need source/rank/component attribution and
  non-reversible query correlation.
- Release-candidate observation, promotion, and rollback rehearsal remain.

## Non-negotiable principles

1. Markdown remains the source of truth. LanceDB is always rebuildable.
2. Existing version-1 memories remain readable throughout the upgrade.
3. No automatic migration writes occur at startup or during retrieval.
4. Retroactive changes are proposed first, reviewed, and applied separately.
5. Applying a migration requires a vault snapshot and a stable plan hash.
6. Tests never read or write the live vault, Claude settings, hooks, or metrics.
7. Sensitive memories are denied injection unless policy explicitly allows it.
8. Reflection and extraction never change type, tier, or project implicitly.
9. Every mutation preserves identity and emits sufficient provenance.
10. Each deployed build reports a package version and source revision.

## Program phases

The upgrade is organized into four program phases. Milestones below are the
implementation units within those phases.

| Phase | Outcome | Included work | Status |
|---|---|---|---|
| P0 | Integrity and operational safety | Safe mutations, scope isolation, test isolation, episode correctness, extraction reliability | complete; merged in PRs #18 and #19 |
| P1 | Prospective memory quality | Schema v2, lifecycle state, sensitivity policy, create/update/supersede extraction | complete; merged in PR #20 |
| P2 | Retroactive corpus improvement | Auditing, normalization, deduplication, atomization, supersession, reviewed migration | complete; merged in PR #21 |
| P3 | Retrieval quality and production readiness | Long-memory retrieval, MCP/metrics improvements, versioning, rehearsal, rollout | parts 1–2 and build identity complete locally |

### P0: integrity and operational safety

P0 ensures Nexus cannot corrupt, leak, or silently lose memory state before
more sophisticated automation is introduced.

#### P0-A: merged in PR #18

- Side-effect-free inspection and search.
- Access tracking only for memories actually injected.
- Atomic Markdown writes and cross-process mutation locks.
- Safe update, touch, feedback, delete, prune, and decay operations.
- Reflection updates in place and preserves identity and provenance.
- Reflection rejects invalid and cross-scope plans.
- Context and episodes are isolated to global plus the active project.
- Episode sorting occurs before result limiting.
- Tests cannot mutate live hooks, metrics, or vault state.

#### P0-B: merged in PR #19

- Per-transcript extraction state and conservative legacy-state migration are
  implemented using versioned, atomic state writes.
- Per-transcript leases, stale-lock recovery, and repeated-Stop debounce prevent
  overlapping write sets while allowing separate transcripts to progress.
- Durable failure state and bounded exponential retry/backoff retain the cursor
  until parsing and all accepted memory/episode writes succeed.
- `nexus status` now reports credential availability, extraction attempts,
  success, backlog, retries, locks, and categorized last failure.
- Stale-memory status now exposes current prune candidates, memories blocked by
  the lifetime-access rule, and the last recorded prune run. Completed prune
  runs are recorded even when they remove nothing.

P0 does not introduce automatic hard deletion. It makes stale-memory state
visible and safe to act on; lifecycle-aware archival and supersession arrive in
P1, while reviewed bulk cleanup arrives in P2.

### P1: prospective memory quality

P1 improves every memory created or changed after rollout:

- Add backward-compatible schema version 2.
- Represent active, superseded, contested, and archived lifecycle states.
- Add canonical project identity, summaries, temporal validity, evidence,
  sensitivity, and injection policy.
- Make extraction choose explicit create, update, supersede, or ignore actions.
- Ground automatic changes in transcript/session evidence.
- Replace lifetime `access_count == 0` prune eligibility with lifecycle state
  and recent-use/relevance signals.
- Report stale candidates without automatically deleting them.

### P2: retroactive corpus improvement

P2 derives improvements from what Nexus has already stored:

- Detect exact and semantic duplicates.
- Remove or archive empty and malformed memories through reviewed actions.
- Normalize project aliases, types, tiers, and tags.
- Split compound memories into atomic facts while preserving ancestry.
- Convert prose-only supersession into structured lifecycle relationships.
- Generate summaries and sensitivity/injection-policy proposals.
- Apply only approved actions using snapshots, a journal, resume, and rollback.
- Rebuild affected vectors and verify retrieval against historical episodes.

### P3: retrieval quality and production readiness

P3 makes the upgraded corpus explainable and deployable:

- Preserve semantic coverage for long memories.
- Enforce lifecycle, project, temporal, and sensitivity filters everywhere.
- Add MCP pagination and complete audit metadata.
- Record retrieval source, rank, score components, and extraction outcomes.
- Establish regression fixtures and latency/context-size budgets.
- Introduce shared runtime version/build identity.
- Rehearse migration, ship `1.1.0` release candidates, observe, and roll back if
  acceptance criteria fail.

## Milestone map

| Milestone | Program phase | Scope | Status |
|---|---|---|---|
| 0 | P0-B | Extraction reliability gate | complete; merged in PR #19 |
| 1 | P1 | Versioned memory schema and compatibility | complete; merged in PR #20 |
| 2 | P1 | Lifecycle-aware extraction and mutation | complete; merged in PR #20 |
| 3 | P2 | Proposal-first retroactive audit and migration | complete; merged in PR #21 |
| 4 | P3 | Retrieval, MCP, and observability improvements | retrieval and MCP/CLI complete locally; metrics next |
| 5 | P3 | Release, migration rehearsal, and rollout | build identity complete locally; rehearsal and rollout pending |

Milestone 0 was classified as P0 during the audit. It is intentionally the
first work on the P1 development branch because reliable extraction is a
prerequisite for introducing richer schema and lifecycle actions.

## Milestone 0 [P0-B]: extraction reliability gate

### State model

- Replace `~/.nexus/extract-state.json`'s single cursor with versioned,
  per-transcript state.
- Key transcript state by a stable transcript/session identifier, not basename
  alone.
- Track at least `last_uuid`, `last_attempt_at`, `last_success_at`,
  `consecutive_failures`, and `next_retry_at`.
- Write state atomically and preserve unknown future fields.
- Migrate the legacy cursor conservatively without replaying every transcript.

### Concurrency and scheduling

- Acquire a per-transcript extraction lock before reading state or a transcript.
- Treat an already-held lock as a successful no-op for Stop-hook callers.
- Recover stale locks without allowing two owners to mutate state concurrently.
- Debounce repeated Stop events for the same transcript.
- Advance the cursor only after the extraction result has been parsed and all
  accepted writes have completed.
- Bound retries with exponential backoff and jitter.

### Health and authentication

- Add extraction health to `nexus status` with last success, last error,
  backlog, active locks, retry time, and credential availability.
- Differentiate missing credentials, authorization failure, rate limiting,
  transient API failure, malformed model output, and local I/O failure.
- Keep Stop hooks non-blocking and fail-open for the host application.
- Avoid logging transcript content, credentials, or raw sensitive prompts.

### Gate acceptance

- Parallel extraction attempts for one transcript produce one write set.
- Separate transcripts progress independently.
- Failure never advances a transcript cursor.
- A successful retry advances exactly once.
- Legacy state migration is covered by tests.
- Health output explains a disabled or unhealthy extractor without log digging.

### Implementation evidence (2026-09-08)

- 164 automated tests pass, including overlapping Stop events, independent
  transcripts, legacy cursor migration, corrupt-state fail-closed behavior,
  stale-lock recovery, debounce, backoff, partial-write retry, raw-response
  redaction, health reporting, and prune-run visibility.
- TypeScript source and migration type-checks pass.
- A disposable compiled build completed a successful extraction, suppressed an
  immediate duplicate Stop through debounce, and reported the expected healthy
  state without changing the repository's live `dist` build.
- At this P0-B checkpoint the package/runtime version remained `1.0.0`; shared
  version plus source revision identity was subsequently delivered in P3.

## Milestone 1 [P1]: versioned memory schema

Introduce schema version 2 using optional frontmatter fields with conservative
defaults for existing files.

| Field | Purpose | Default for existing memories |
|---|---|---|
| `schema_version` | Enables compatible parsing and migrations | `1` |
| `canonical_project_id` | Stable normalized project scope | normalized `project` |
| `summary` | Concise retrieval and embedding representation | first meaningful line |
| `status` | `active`, `superseded`, `contested`, or `archived` | `active` |
| `supersedes` | IDs replaced by this memory | `[]` |
| `observed_at` | When the fact or preference was observed | `created` |
| `valid_from` | Earliest known validity | absent |
| `expires_at` | Known review/expiry boundary | absent |
| `evidence_refs` | Episode, transcript, or source references | `[]` |
| `sensitivity` | `normal`, `personal`, `confidential`, or `restricted` | `normal` |
| `injection_policy` | `automatic`, `on_request`, or `never` | `automatic` |

### Schema behavior

- Parsers expose resolved defaults without rewriting old files.
- New writes use schema version 2 after compatibility tests pass.
- `status != active` is excluded from ordinary context retrieval.
- `on_request` and `never` memories are excluded from automatic hooks.
- Decisions remain decay-exempt, but can still be explicitly superseded.
- Stale eligibility uses lifecycle state, last access time, decayed relevance,
  confidence, and evidence—not lifetime access count as a permanent veto.
- Automatic maintenance may mark or propose archival, but cannot hard-delete.
- Type, tier, and canonical project changes use a dedicated move operation,
  never a generic content patch.
- Supersession updates both the successor and predecessor under locks and emits
  provenance events.

### Gate acceptance

- Version-1 and version-2 files can coexist in one vault.
- Round trips preserve unknown frontmatter fields.
- Default retrieval behavior is unchanged for ordinary version-1 memories.
- Lifecycle and injection-policy filters are enforced in keyword, semantic,
  high-weight, CLI, MCP, and hook paths.
- Schema fixtures cover every status, sensitivity, and policy combination.

## Milestone 2 [P1]: lifecycle-aware extraction

Expand extraction output from create-only candidates to explicit actions:

```json
{
  "actions": [
    { "action": "create", "memory": {} },
    { "action": "update", "id": "...", "patch": {} },
    { "action": "supersede", "id": "...", "replacement": {} },
    { "action": "ignore", "reason": "..." }
  ]
}
```

The action schema is implemented in `src/extraction-actions.ts` and is validated
mechanically before the extraction pipeline performs any mutation.

### Candidate selection

- Retrieve existing candidates from the active project plus global scope.
- Combine keyword and semantic candidates instead of showing an arbitrary first
  page of memories.
- Include IDs, type, scope, summary, lifecycle state, timestamps, confidence,
  and evidence in the model input.
- Detect duplicate and contradictory actions within the same extraction batch.
- Require grounding in transcript turns and attach evidence references.

### Action rules

- Prefer `update` for clearer or additive knowledge with the same meaning.
- Prefer `supersede` when a newer fact invalidates an earlier one.
- Use `create` only when no compatible memory exists.
- Never delete directly from automatic extraction.
- Never change sensitivity or injection policy to a less restrictive value
  automatically.
- Reject cross-project targets and invalid IDs mechanically.

### Gate acceptance

- Repeated processing of the same turns is idempotent.
- Explicit corrections supersede or update instead of duplicating.
- Same-batch duplicates collapse before writing.
- Invalid model actions cause no partial mutations.
- Provenance connects actions to transcript/session evidence.

### P1 implementation evidence (2026-09-08)

- Version-1 reads resolve defaults without writing; all new memories are written
  as schema version 2 while preserving unknown frontmatter on later updates.
- Lifecycle, temporal, and injection-policy filters are enforced across keyword,
  semantic, high-weight, CLI, MCP, extraction, and reflection paths.
- Dedicated move and two-sided supersession operations preserve identity, use
  mutation locks, rebuild affected vectors, and emit linked provenance.
- Wrong feedback marks active memories contested; stale feedback archives them,
  removing both from normal retrieval without hard deletion.
- Extraction selects a bounded union of keyword and semantic candidates, exposes
  audit metadata to the model, validates create/update/supersede/ignore actions,
  requires transcript-turn evidence, and rejects scope or privacy relaxation.
- Exact and semantic same-batch duplicates collapse before writes. Deterministic
  memory and episode IDs plus persisted validated plans make partial-write retries
  resumable without another model call.
- 199 automated tests and both TypeScript type-checks pass. The installed `dist`
  was rebuilt successfully. Fresh MCP clients confirmed all 13 tools, schema-v2
  writes, move and supersede operations, lifecycle filtering, and denial of
  `never`-policy retrieval first against a disposable vault and then in a
  reversible live-vault test. All four live test memories were deleted afterward.

## Milestone 3 [P2]: retroactive audit and migration

Build a two-stage workflow: analyze into a durable plan, then apply an approved
plan. Analysis must never mutate the vault.

### Audit findings

The analyzer should propose, with confidence and reasons:

- exact duplicate IDs or content;
- semantic duplicates and near-duplicates;
- empty or malformed memories;
- incorrect type or tier assignments;
- project aliases and path-shaped project names;
- tag normalization and singleton-tag cleanup;
- prose-only supersession that should become structured lifecycle data;
- memories whose lifetime access count currently masks clear staleness;
- compound memories that should split into atomic memories;
- missing summaries and truncated embedding coverage;
- sensitive content requiring restricted injection policy.

### Plan artifact

Each proposed action contains:

- a stable action ID;
- action type and affected memory IDs;
- before and proposed after state;
- confidence, evidence, and explanation;
- dependencies on other actions;
- risk level and whether human review is mandatory.

The complete artifact records schema version, vault fingerprint, generation
time, tool/build version, and a deterministic plan hash.

### Apply and rollback

- Require an explicit plan file and matching vault fingerprint.
- Support selecting or rejecting individual actions before apply.
- Snapshot affected Markdown and provenance files before mutation.
- Apply actions in dependency order with a journal and resumable checkpoints.
- Abort before mutation if validation fails.
- Rebuild affected embeddings after successful application.
- Emit an apply report and support rollback from the snapshot.
- Make reapplying a completed plan a safe no-op.

### Gate acceptance

- Dry-run against a copied real vault produces zero source-vault changes.
- Exact duplicates and empty memories are found deterministically.
- LLM-assisted proposals remain review-only.
- An induced mid-apply failure can resume or roll back without data loss.
- A second application is idempotent.

### Implementation status (2026-09-09)

P2 was merged in PR #21 from `codex/nexus-memory-p2-migration`, based directly
on merged P1 commit `3dbad0d`.

- `nexus audit analyze` produces a read-only, schema-versioned JSON plan with a
  vault fingerprint, build metadata, stable action IDs, before/after state,
  confidence, evidence, dependencies, risk, review requirements, and a
  tamper-detecting plan hash. Memory bodies are represented by hashes and
  lengths instead of being copied into the artifact.
- Deterministic checks cover duplicate IDs/content, empty and malformed files,
  legacy schema upgrades, path/type/tier/project mismatches, tag cleanup,
  prose-only supersession, historical-access staleness, compound memories,
  missing summaries, and credential-like content. Long-memory embedding risk
  was intentionally retired in P3 part 1 once deterministic chunk coverage was
  implemented.
  Optional local embeddings add semantic near-duplicates. Optional Claude
  assistance is constrained to manual, human-review-only suggestions and
  rejects invented memory IDs. A local privacy preflight excludes detected
  secrets as well as non-automatic or non-normal memories before any content is
  sent to Claude.
- `nexus audit review` records per-action approvals and rejections;
  `--approve-safe` selects only deterministic low-risk actions that do not
  require human review. Manual, semantic, destructive, and LLM suggestions
  cannot bypass review.
- `nexus audit apply` requires an unchanged vault fingerprint and approved
  mechanical actions. It writes a checksum-verified snapshot of memory and
  provenance files, journals each dependency-ordered checkpoint, resumes an
  interrupted run, rebuilds affected embeddings, measures recall of memories
  linked from historical episodes, emits a hashed apply report, and turns a
  repeated completed apply into a no-op. `nexus audit verify` exposes the same
  read-only episode-linked recall check independently.
- Apply and rollback hold a migration lock and drain active per-memory locks;
  canonical writes now keep their derived index and provenance work inside the
  same lock, so other Nexus processes cannot straddle the snapshot window.
  Rollback validates the report, current memory/provenance guard, snapshot
  location, and every snapshot checksum before restoring anything.
- Legacy memories now derive missing type, tier, and project metadata from
  their canonical directory and safely normalize string-form tags. Indexed
  file paths are confined to the active vault, preventing a copied LanceDB
  index from following stale absolute paths back into the source vault.
- Actions affecting the same legacy record depend on its schema upgrade, so a
  later repair cannot accidentally undo an archival, sensitivity restriction,
  move, or supersession.

The automated suite now passes 216 tests plus both TypeScript checks and the
production build. A copied 158-memory live vault produced a 219-action semantic
plan (including four near-duplicate findings) without source changes. A dry-run
validated all 158 low-risk schema upgrades with the copy fingerprint unchanged.
An intentional real apply first exposed the stale absolute-index-path issue;
after the fail-closed fix, that same journal resumed, applied one upgrade,
proved reapplication was a no-op, and rolled back to the exact original vault
fingerprint. The compiled historical verification evaluated 50 of the latest
100 episodes that had eligible links: episode hit rate at 10 was 94.0% and
linked-memory recall at 10 was 94.8%. It also surfaced 35 broken historical
links for future review without rewriting episodes.

## Milestone 4 [P3]: retrieval, MCP, and observability

### Retrieval representation

- [x] Embed the concise summary plus structured identity fields on every chunk.
- [x] Split long bodies deterministically with bounded overlap so tail content
  remains discoverable.
- [x] Keep chunk vectors rebuildable and mapped to one canonical memory ID;
  collapse chunk hits before applying the requested result limit.
- [x] Retrieve active, temporally eligible memories and enforce injection policy
  before ranking when the current index schema is present.
- [x] Restrict automatic semantic retrieval and extraction deduplication to
  global plus the active project, without unrelated-project leakage.
- [x] Preserve compatibility with an older single-vector index and provide
  `nexus index --force` as the full schema-upgrade path.
- [x] Keep the visualizer canonical by averaging chunk vectors into one
  normalized representative per memory.
- Evaluate keyword, semantic, and high-weight contributions separately.

Part 1 implementation evidence (2026-09-09): 225 automated tests pass across
20 files, including long-tail retrieval, canonical result collapsing, legacy
index compatibility, lifecycle/temporal/policy/project prefilters, and chunked
visualization. Both TypeScript checks and the production build pass. A copied
159-memory vault rebuilt successfully with the current schema; a synthetic fact
placed only at the tail of a long project memory ranked first for its semantic
query, while a stronger exact-match control in an unrelated project was
excluded.

### MCP and CLI

- [x] Return full metadata from `get_memory` without recording access.
- [x] Add filter-bound, cursor-based pagination to `list_memories` and episode
  listing, ordered by creation time and canonical ID.
- [x] Include lifecycle, scope, temporal, confidence, access, sensitivity, and provenance
  summaries in audit-oriented responses.
- [x] Add explicit audit/plan/apply commands without overloading `reflect`
  (delivered in P2).
- [x] Show stale-candidate counts, last prune/audit-apply run, and the reason each memory
  is retained or proposed for archival.
- [x] Keep mutation tools narrow and mechanically validated; part 2 changes
  read-only surfaces only.

Part 2 adds stable keyset pages that do not repeat older records when new items
arrive between reads. Cursors are opaque, bound to the tool and active filters,
and rejected when malformed or reused with a different query. Memory reads now
include schema, lifecycle, temporal, scope, access, confidence, evidence,
ancestry, sensitivity, provenance-event summary, and the same stale-handling
decision used by maintenance. Episode pages include linked memory IDs. CLI
status scans only checksum-valid audit apply reports and can print every
memory's retention reason with `--stale-details`.

Part 2 implementation evidence (2026-09-09): 231 automated tests pass across
22 files, including stable insertion-safe pages, creation-time tie-breaking,
malformed and cross-filter cursor rejection, full metadata without access
mutation, episode memory links, prune-decision explanations, and latest valid
audit-report discovery. Both TypeScript checks, the production build, and a
compiled `nexus status` smoke test pass against the local 159-memory vault.
Compiled MCP handlers also returned the first of 159 memory records and the
first of 41 Nexus episodes with opaque continuation cursors.

### Metrics

- Record canonical project, retrieval source, rank, and score components.
- Do not store raw prompts by default; use a non-reversible query fingerprint
  when correlation is required.
- Track extraction attempts, outcomes, backlog, retries, action types, and
  duplicate avoidance.
- Add retrieval evaluation fixtures derived from historical episodes.
- Establish latency and context-size budgets before rollout.

### Gate acceptance

- Long-memory tail facts are retrievable in integration tests.
- Automatic injection never returns restricted or unrelated-project memories.
- MCP list pagination is stable across repeated reads.
- Metrics can explain why an injected memory was selected.
- Retrieval latency stays within the agreed hook budget.

## Milestone 5 [P3]: versioning and rollout

### Build identity

- [x] Use `package.json` as the release-version source (`1.1.0-rc.1`).
- [x] Expose the same version through CLI, MCP server metadata, status output,
  and audit plans.
- [x] Add a build revision sourced from Git or CI without modifying tracked
  files; build metadata is generated only inside ignored `dist/` output.
- [x] Make `nexus --version` report both values, for example
  `1.1.0-rc.1+g<sha>`.
- [ ] Tag release candidates and releases (`v1.1.0-rc.1`, then `v1.1.0`).

Build-identity evidence (2026-09-09): the compiled CLI reports
`1.1.0-rc.1+g70cf945a683d.dirty`, correctly identifying both its source commit
and uncommitted P3 part 2/version work. Package, CLI, MCP, status, and audit code
all consume the shared runtime identity. Clean committed builds omit `.dirty`.
The complete suite passes 233 tests across 23 files, both TypeScript checks, and
the production build.

The proposed P1 release line is `1.1.0` because schema, extraction, and retrieval
behavior are expanding rather than receiving a patch-only fix.

### Rollout sequence

1. Build into an isolated worktree/output path; do not overwrite live `dist`.
2. Run unit, integration, type, and formatting checks.
3. Smoke-test a disposable vault containing both schema versions.
4. Export and copy the real vault for migration rehearsal.
5. Run audit and dry-run against the copy.
6. Review proposals, apply to the copy, rebuild its index, and evaluate recall.
7. Tag and install a release candidate.
8. Observe extraction health, hook latency, and retrieval quality.
9. Promote to `1.1.0` only after the observation window passes.

### Rollback

- Retain the previous build and executable target.
- Retain the pre-migration vault snapshot and plan/apply journal.
- Restore the previous executable and snapshot independently.
- Never require the new LanceDB layout to read the Markdown backup.

## Milestone 6 [P4]: post-audit detector precision and review surfaces

Milestone 6 is the remediation pass that the first full audit of the live vault
made necessary. It carries no schema change and no new capability; it corrects
detectors that were wrong in practice and finishes the review surfaces that the
P1-P3 schema work left unrendered.

### Evidence that motivates this milestone

The first end-to-end audit against the real vault (2026-09-09, 159 memories,
191 proposed actions) resolved to 160 mechanically applied actions and 31
findings needing human review. **27 of those 31 were noise.** A review step that
is wrong 87% of the time trains the operator to skip it, which defeats the
proposal-first principle P2 was built on.

Separately, `computeVizData` was extended this week to emit lifecycle, scope,
temporal, provenance, and prune fields, but `src/viz/template.ts` references
none of them. The visualizer therefore renders archived and superseded
memories as if they were live — a correctness problem, not a cosmetic one, and
one this session created six instances of.

### Detector precision

- [ ] Gate `compound-memory` (audit.ts:780) on `status === 'active'`. It is the
  only detector missing a status check, so it re-proposes splits against
  archived and superseded records on every run, forever.
- [ ] Retune the `compound-memory` threshold. Current rule is
  `content.length > 240 && (bulletCount >= 3 || headingCount >= 2)`. The house
  "Why: / How to apply:" convention uses bullet lists, so the bullet path fires
  on well-formed short preferences. The discriminating signal for a genuine
  compound record is **multiple distinct topical sections**, not bullet count.
- [ ] Add a predecessor-existence gate to `prose-supersession` (audit.ts:759).
  It currently fires on `/\b(replaces?|supersedes?|no longer|used to|previously)\b/i`
  alone, with no check that anything exists to link to. When no plausible
  predecessor exists, silence is the correct output.
- [ ] Normalize and sort tags in `saveMemory` so newly created memories do not
  immediately trip `tag-normalization`.

Deliberately **not** changed: `empty-memory` firing on archived records is a
designed two-stage lifecycle (archive active/contested, then propose delete once
archived), and the integrity/security detectors `schema-upgrade`,
`malformed-memory`, `duplicate-id`, and `sensitive-content` must keep covering
the whole corpus including archived records. No blanket status filter is applied
across detectors. `prose-supersession`, `stale-memory`, and `semantic-duplicate`
are already correctly gated.

The generic-singleton-tag removal in `addTagActions` depends on corpus-wide tag
frequency and is intentionally not ported to the write path.

### Visualizer review surfaces

In scope because the program excludes only "a visualizer redesign unrelated to
audit/review needs." These are audit/review needs. Extend the existing node
rendering and filter idiom in `template.ts`; do not redesign it.

- [ ] Render lifecycle `status`, visually distinguishing active from contested,
  archived, and superseded.
- [ ] Draw `supersedes` as edges, reusing the existing edge concept.
- [ ] Surface `prune_candidate` and `prune_reason`.
- [ ] Add a `byStatus` metric tile and a `build.display` stamp.

### Gate acceptance

- A `--no-semantic` re-analyze of the live vault flags the two genuine compound
  records and none of the nine rejected as false positives. Measured offline
  against the corpus before implementation: the chosen rule scores 2/2 genuine
  and 0/9 false, where the shipped rule scored 1/2 and 9/9.
- `prose-supersession` proposes at most one finding on the live corpus, and it
  is `1ad3af43` — the only record whose prose explicitly claims to supersede
  something ("Supersedes several earlier positions").
- A newly saved memory produces no `tag-normalization` finding.
- Total `--no-semantic` findings against the live vault drop from 38 to 4.

Threshold calibration note: `COMPOUND_MIN_CHARACTERS = 5500` sits between a
record the owner declined to split (5097 characters) and one he chose to split
(5635). Structure alone does not separate those two — the declined record has
*more* sections and paragraphs — because the real accept/reject call was about
how long the knowledge would stay useful, which no deterministic detector can
read. The detector therefore aims only to eliminate obvious false positives and
leave the judgment to review.

The predecessor gate went through five measured variants. Whole-memory tag
overlap yielded 5 false positives per true positive. Requiring the *sentence
containing the trigger word* to name a token distinctive to the candidate — not
merely shared with it — is what collapsed the noise, because it rejects
mechanical uses of the word ("simulateMulligan replaces up to three Atlas
cards", "run with `--replace`") that describe behaviour rather than lineage.
- Archived and superseded memories are visually distinct from active ones in the
  visualizer, and `computeVizData`'s injectable `nowMs` seam is used to test
  prune-candidacy rendering deterministically.
- The full automated suite and both TypeScript checks pass.

### Known gap, deliberately deferred

`supersede_memory` is 1:1. The guard at vault.ts:1100 rejects an
already-superseded predecessor, so a 1:N compound split cannot be expressed as
supersession and must be recorded as archive-the-original plus `evidence_refs`
lineage on each successor. Relaxing that guard to permit additional distinct
successors is a feature, not a defect, and is kept out of this milestone so the
detector review stays reviewable on its own.

## Testing strategy

Every milestone adds tests before or with implementation.

| Layer | Required coverage |
|---|---|
| Unit | schema defaults, action validation, locks, backoff, plan validation |
| Integration | concurrent extraction, mixed-schema vault, migration failure recovery |
| CLI | status health, version output, audit/dry-run/apply contracts |
| MCP | pagination, complete metadata, lifecycle and sensitivity filters |
| Retrieval | project isolation, long-memory recall, lifecycle filtering |
| Manual | copied-vault rehearsal and release-candidate observation |

Required checks at each milestone boundary:

1. `pnpm type-check`
2. `pnpm test`
3. `pnpm build` in an isolated output/worktree
4. `git diff --check`
5. Disposable-vault smoke test

Tests that create temporary vaults must wait for background embedding work or
inject a deterministic embedding stub before deleting their directories. This
prevents LanceDB cleanup warnings and catches real asynchronous write leaks.

## Proposed implementation order

Keep commits independently reviewable in this order:

1. Extraction state schema, lock, and legacy-state migration.
2. Extraction health/status and failure taxonomy.
3. Shared build/version identity.
4. Version-2 parser types and backward-compatible defaults.
5. Lifecycle and injection-policy filtering.
6. Atomic supersede/move operations and provenance.
7. Extraction action schema and candidate retrieval.
8. Audit plan schema and deterministic analyzers.
9. LLM-assisted proposal generation.
10. Apply journal, snapshot, resume, and rollback.
11. Long-memory embedding representation.
12. MCP pagination, rich metadata, and expanded metrics.
13. Copied-vault rehearsal and release-candidate rollout.

## Phase exit gates

| Phase | Exit gate |
|---|---|
| P0 | Extraction concurrency, state migration, retry, and health tests pass; no cursor advances on failure |
| P1 | Mixed schema versions work; lifecycle/sensitivity filters cover every retrieval path; extraction actions are idempotent |
| P2 | Copied-vault audit is review-only; apply is snapshot-backed, resumable, reversible, and idempotent |
| P3 | Long-memory recall, MCP metadata, metrics, build identity, release rehearsal, and rollback checks pass |

Starting a later phase requires the prior phase's automated gate to pass. Work
may be designed in parallel, but it must not be enabled in the live system out
of order.

## Out of scope for the P0-P3 program

- Fully autonomous destructive cleanup of the live vault.
- Multi-user or cloud synchronization.
- Replacing Markdown as the source of truth.
- Changing the embedding model solely for benchmark gains.
- A visualizer redesign unrelated to audit/review needs.
- Automatically relaxing sensitivity or injection restrictions.

## Program definition of done

The memory-system upgrade is complete when:

- extraction is concurrency-safe, observable, and resumable;
- new memories use schema version 2 while old memories remain readable;
- automatic extraction can safely create, update, and supersede;
- retroactive cleanup is proposal-first, reviewable, reversible, and rehearsed;
- retrieval respects lifecycle, project, temporal, and sensitivity boundaries;
- long memories retain semantic coverage;
- MCP and metrics explain what was retrieved and why;
- CLI and MCP report a distinct `1.1.0` build identity;
- the full automated suite and copied-vault rehearsal pass;
- release and rollback procedures are documented and exercised.

## Decision log

| Date | Decision | Rationale |
|---|---|---|
| 2026-09-08 | Branch P1 from merged P0 on `main` | Avoid a stacked branch after PR #18 merged |
| 2026-09-08 | Treat extraction reliability as milestone 0 | It is residual P0 and gates schema-aware automation |
| 2026-09-08 | Organize the program as P0 through P3 | Separate integrity, prospective quality, retroactive repair, and production readiness |
| 2026-09-08 | Use proposal-first retroactive migration | Existing memories must not be rewritten opaquely |
| 2026-09-08 | Recommend the `1.1.0` release line | P1 expands schema and runtime behavior |
| 2026-09-09 | Use deterministic overlapping chunks for P3 retrieval | Preserve tail recall while keeping Markdown canonical and public results memory-shaped |
| 2026-09-09 | Store routing metadata in the rebuildable vector cache | Filter lifecycle, time, policy, and project before semantic ranking without changing the source of truth |
| 2026-09-09 | Tune detectors against the live corpus, not by reasoning | The shipped compound rule was wrong on 9 of 11 real records; candidate rules were scored before selection |
| 2026-09-09 | Gate prose-supersession on the trigger sentence naming a distinctive token | Whole-memory tag overlap produced 5 false positives per true positive |
| 2026-09-09 | Keep detector status filtering per-detector, never blanket | empty-memory intentionally escalates archived records to delete, and integrity checks must cover the whole corpus |
| 2026-09-09 | Ship prune eligibility to the visualizer instead of reimplementing it | The template duplicated the thresholds behind a hand-sync comment |
