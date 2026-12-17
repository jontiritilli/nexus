# Audit and Repair

How to inspect an existing vault for problems, decide what to do about them, and
repair records without corrupting the index.

For the command surface and flags, see
[CLI Reference — Retroactive audit and migration](cli.md#retroactive-audit-and-migration).
For apply-safety guarantees and the prune floor, see
[Memory Management](memory-management.md#5-retroactive-audit-and-migration).
This guide covers the parts those two do not: what each detector actually looks
for, how to interpret a finding, and how to carry out the repairs that the
engine deliberately refuses to perform for you.

## The model

Auditing is **proposal-first** and splits into four separable stages:

| Stage | Writes to the vault? | Produces |
|---|---|---|
| `analyze` | never | a JSON plan of proposed actions |
| `review` | plan file only | approve/reject decisions on that plan |
| `apply` | yes, snapshot-backed | a snapshot, journal, and report |
| `rollback` | yes, restores snapshot | the pre-apply state |

The separation exists because a memory corpus is not code: there is no test
suite that tells you whether archiving a record was correct. So nothing is
rewritten opaquely. `analyze` can be run freely and often — it is read-only.

## Detector reference

Every finding names an `action_type`. The `mutation` field decides whether the
engine can carry it out (`update`, `move`, `repair`, `delete`, `supersede`, `alias-remove`) or
whether it is `manual` — a proposal for a human, which apply will never execute.

| Action type | Fires when | Mutation | Risk | Review |
|---|---|---|---|---|
| `malformed-memory` | frontmatter cannot be parsed or coerced into a valid record | `manual` | high | always |
| `duplicate-id` | two or more files claim the same logical memory ID | `manual` | high | always |
| `schema-upgrade` | record is below the current schema version | `repair` | low / medium¹ | only if ambiguous |
| `exact-duplicate` | normalized content is byte-identical after whitespace/case folding | `supersede` or `manual`² | medium | always |
| `semantic-duplicate` | cosine similarity ≥ threshold (default `0.88`) | `supersede` or `manual`² | high | always |
| `empty-memory` | body is empty; active/contested → archive, already inactive → delete | `update` / `delete`³ | medium / high | always |
| `scope-normalization` | metadata type/tier/project disagrees with the file's physical location | `move` | medium | always |
| `tag-normalization` | tags need dedupe, case/spacing normalization, or sorting | `update` | low⁴ | only if dropping tags |
| `missing-summary` | `summary` frontmatter is absent or blank | `update` | low | no |
| `stale-memory` | past its lifecycle-adjusted horizon despite historical accesses | `update` | medium | always |
| `sensitive-content` | credential-like content detected locally. Sets `restricted` and `on_request`, and says the body is agent-retrievable | `update` | high | always |
| `policy-migration` | a record holds the retired `never` policy (see [below](#migrating-legacy-never-policies)) | `update` | medium | always |
| `prose-supersession` | prose describes a change over time **and** names a plausible predecessor | `manual` | high | always |
| `compound-memory` | ≥ 5500 characters **and** (≥ 2 section markers or ≥ 4 substantial paragraphs) | `manual` | high | always |
| `citation-backfill` | an active, uncited memory names stable code paths (`path`, `path:line`) that exist today | `update` | low | no |
| `citation-invalid` | some (drift) or all (withheld) of a memory's cited files, lines, or symbols no longer resolve | `manual` | medium | always |
| `validation-backfill` | an active or contested memory has no `last_validated`; seeds it from helpful feedback, last access, or creation | `update` | low | no |
| `derivation-orphan` | an active `deductive` or `inductive` memory has a `derived_from` source that is deleted, superseded, or archived | `manual` | medium | always |
| `alias-stale` | an entry in `_config/project-aliases.json` is malformed (empty target, or target equals the old slug). An alias that is merely unused is never flagged, because it still protects saves, hooks, and other machines that use the old name | `alias-remove`⁵ | low | always |

¹ Low when the upgrade is unambiguous, medium when it had to guess at a field
and therefore requires review. Most other actions on the same memory
`depends_on` its schema upgrade, so it is usually applied first.
² See [the duplicate fork](#the-duplicate-fork) below.
³ Deleting an already-archived empty record is intentional escalation, not a
bug — see [why archived records keep reappearing](#why-archived-records-keep-reappearing).
⁴ Escalates to medium and requires review when it would drop generic singleton
tags.
⁵ Touches the alias file, not a memory, so the action has no `memory_ids`.
Apply removes the entry, rewrites the file atomically, and deletes the file when
it becomes empty. It refuses if the entry changed since the audit. The alias
file is in the rollback snapshot, so rollback restores it. Never auto-approved
by `audit run` or `dream`.

`long-memory` is declared in `AUDIT_ACTION_TYPES` but is not currently emitted
by any detector. Reserved.

### Why `compound-memory` and `prose-supersession` look the way they do

Both were retuned in Milestone 6 after their first run against a real vault
produced 27 noise findings out of 31. The current rules are calibrated against
that corpus:

- `compound-memory` requires **length and structure together**. Section markers
  are Markdown headings, `=== RULE ===` dividers, or ALL-CAPS label lines. The
  earlier rule keyed on bullet count, which fired on any well-formed short
  preference, because the house `Why:` / `How to apply:` convention is a bullet
  list.
- `prose-supersession` requires the *sentence containing the trigger word* to
  name a token distinctive to the candidate predecessor — present in the
  candidate's title, absent from the subject's own. This is what separates real
  lineage from mechanical uses of the same words, such as "the simulator
  replaces up to three cards" or "run with `--replace`".

The character floor is deliberately conservative and cannot capture whether a
long record is *worth* splitting; see the calibration note in
[the upgrade plan](plans/memory-system-upgrades.md) for why that judgment stays
with review.

### The duplicate fork

Both duplicate detectors produce one of two very different mutations:

- **`supersede`** — mechanically applicable. Requires that both records are in
  the same scope, the loser is `active` or `contested`, and the keeper is
  `active`.
- **`manual`** — everything else. The explanation reads "their scopes or
  lifecycle states prevent automatic supersession."

A global-vs-project duplicate pair therefore always lands as `manual`, because
supersession cannot cross scopes. Resolving it takes two steps; see
[cross-scope duplicates](#2-cross-scope-duplicates).

## Reviewing a plan

All actions start as `pending`. The decision vocabulary is exactly:

```
pending | approved | rejected
```

### Stepping through a plan

Run `nexus audit review` with no flags in a terminal. It analyzes the vault
(without the slow semantic pass), then walks you through the pending actions:

```
[1/1] audit-f1d7667a  prose-supersession  high risk  confidence 0.65  review required
  Why: 6428fbca names 4d319e65. If it replaced that memory, supersede it.
  Memories:
    older 4d319e65  project/exampleapp pattern: TransportClient string bodies without content-type ...
    newer 6428fbca  project/exampleapp context: ryuu.js can replace the toolkit's TransportClient ...
  If approved:
    4d319e65  status: "active" -> "superseded"
    6428fbca  supersedes: [] -> ["4d319e65-06d3-5a31-8ca0-1c9e7147a2e4"]

[a]pprove  [r]eject  [s]kip  [q]uit:
```

- Low-risk actions that need no review come first as one batch with their exact
  changes: approve all, review them one by one, or skip.
- Every other action is shown on its own with the memories involved and what
  approving it would change.
- A finding that needs a change by hand is listed at the end and never offered,
  because the tool cannot carry it out. `review --approve` refuses it too, and
  prints what to do instead.
- When you finish, it asks whether to apply the approved actions now. Applying
  takes the usual snapshot, so `audit rollback` still works.
- Pass a plan path to step through an existing plan instead of a fresh one.

`nexus audit plan` prints the same detail for every action. The flag forms
(`--approve`, `--reject`, `--approve-safe`) still work for scripts, and the
walkthrough needs a terminal.

A rejection lasts only for that plan. The next `analyze` proposes the finding
again.

### Choosing a plan

`audit analyze` saves its plan to `_migrations/plans/` in the vault, named by
time. `audit run` and dreaming leave their review plans in
`_migrations/runs/<run id>/`. Run `plan`, `review`, or `apply` with no path and
Nexus lists the plans it knows, newest first, and asks for a number:

```
Audit plans, newest first:

 1) 2026-11-16 09:54  analyze 6 actions: 0 approved, 6 pending, 0 rejected
      _migrations/plans/audit-2026-11-16T17-54-29-468Z.json
 2) 2026-11-16 09:40  run     3 actions: 0 approved, 3 pending, 0 rejected  [stale: vault changed since this plan]
      _migrations/runs/2026-11-16T17-49-39-684Z/pass-1.json
```

Each line shows where the plan came from, its approved, pending, and rejected
counts, and whether the vault has changed since it was made. A stale plan
cannot be applied: generate a new one. Applied plans and plans with no actions
are hidden; add `--all` to see them. A plan that cannot be read (for example
after a hand edit) is listed as unreadable with the reason. Without a terminal
the list is printed and the command stops, so scripts never wait for input. Pass
a path as before to skip the list.

### Cleaning up old plans

Plans pile up under `_migrations/plans/` and `_migrations/runs/`. Delete the old
ones with:

```
nexus audit clean --dry-run            # list what would go
nexus audit clean                      # delete plans older than 7 days
nexus audit clean --older-than 12h     # a different age: 30m, 12h, 7d
```

It removes only plans and run folders. Reports, journals, and snapshots stay,
because `nexus audit rollback` restores from them. A run folder is kept while any
file in it is newer than the cutoff, and the command refuses while a dream run
is in progress. The picker already hides applied and empty plans, so cleaning is
housekeeping, not something the workflow needs.

Do not edit a plan file by hand. Its hash covers every decision, so an edited
plan is rejected with `Audit plan hash mismatch`. Set decisions with
`nexus audit review`.

### The manual-action trap

**Never approve an action whose mutation is `manual`.** Apply selects *every*
action with `decision === 'approved'`, then rejects the whole batch if any one
of them is `manual`. One wrongly approved manual finding blocks every mechanical
action in the plan, not just itself.

There is no `resolved` state. So once you have carried out a manual finding by
hand, the only way to close it out is `--reject`. That means `rejected` carries
two distinct meanings:

- "this finding was wrong, I am not acting on it", and
- "I did this by hand, out of band".

Nothing in the plan distinguishes them, and **rejections do not persist** — the
next `analyze` regenerates every rejected finding as `pending`, because the
detectors are deterministic over unchanged content. If you need an audit trail,
keep a short external record of what you did and why. A durable reduction in
findings comes from fixing the detector or the content, not from re-rejecting.

### Why archived records keep reappearing

Detectors are gated on lifecycle status individually, not globally, and that is
deliberate:

- `compound-memory`, `prose-supersession`, and `stale-memory` skip non-active
  records entirely.
- The duplicate detectors still *report* on inactive records, but downgrade the
  mutation to `manual` rather than proposing a supersession — see
  [the duplicate fork](#the-duplicate-fork).
- `empty-memory` intentionally *does* fire on archived records, escalating from
  "archive this" to "this can now be deleted".
- The integrity and security detectors — `schema-upgrade`, `malformed-memory`,
  `duplicate-id`, `sensitive-content` — cover the whole corpus including
  archived and superseded records, because a corrupt or credential-bearing file
  is still a problem after it stops being retrievable.

Do not add a blanket "skip inactive" filter; it would break the empty-memory
escalation path and blind the integrity checks.

## Migrating legacy `never` policies

The `never` injection policy is retired. Records that still hold it read as
`on_request` without any change on disk. The `policy-migration` action makes
that permanent. It follows the normal analyze, review, apply, and rollback flow.

- One action per `never` record. The patch is `injection_policy: on_request`.
  Before and after state are recorded.
- Every `never` record maps to `on_request`, `restricted` included. This widens
  what an agent can read. No extra confirmation gate exists beyond review.
- The preview prints counts by sensitivity and lists `restricted` records
  separately. It shows no bodies.
- Review is always required. Neither `audit run`, `audit review --approve-safe`, nor `dream` auto-approves it.
- A repeat run finds nothing to do. An interrupted apply resumes from its journal.
- Apply records provenance with source `backfill:N4`.
- Rollback restores the snapshot bytes, so `never` comes back exactly as stored.
  No write path accepts `never`.
- A missing policy means a legacy record, not an invalid one.
- Apply rebuilds the affected index rows.

```sh
nexus audit policy-migration -o ./policy-migration.json   # preview, writes only the plan
nexus audit policy-migration --rehearse                   # full cycle on a temporary copy of the vault
nexus audit review ./policy-migration.json --approve-type policy-migration
nexus audit apply ./policy-migration.json --dry-run
nexus audit apply ./policy-migration.json
nexus audit rollback <apply-report-path>
```

Rehearse on a copy of the vault first with `--rehearse` (add `--keep-rehearsal`
to keep the copy for inspection). A full `audit analyze` also emits these
actions. Records are never hard deleted.

## Applying

Apply refuses to run unless the plan hash is valid, the vault fingerprint still
matches, and at least one approved mechanical action exists. It snapshots first,
journals every action, and can resume after interruption by re-running the same
command with the same plan.

### What counts as a vault change

The vault fingerprint and the per-memory "changed since the plan" check ignore
access and decay bookkeeping: `last_accessed`, `access_count`, `last_decayed`,
and `weight`. The `UserPromptSubmit` retrieval hook and Stop-hook decay rewrite
those on ordinary use, so a reviewed plan survives agent turns between
`analyze` and `apply`. Any other change to a memory (body, tags, status, scope,
summary, and so on) still invalidates the plan with:

```
Vault changed after audit; generate a new plan before applying.
```

Snapshots still checksum raw bytes, so restore integrity is unaffected. Plans
generated before this rule (1.1.0-rc.2 and earlier) used raw-byte fingerprints
and must be regenerated.

Rollback is stricter: its guard still compares raw memory bytes and the
provenance logs, so access events recorded after an apply block a rollback.
Roll back promptly, or from a terminal without hooks firing.

### Background curation: `dream`

`nexus dream` runs the same loop as `audit run --apply` in the background. Low-risk,
review-free repairs are applied, each pass with its own snapshot, journal, and rollback report.
Everything that needs judgment stays pending in the run's final plan. No change is ever made
to instruction files (`CLAUDE.md`, `AGENTS.md`).

The SessionStart hook runs `nexus dream --if-due --background`. It is silent and starts a
detached run only when every gate passes:

| Gate | Default | Config key (`~/.nexus/config.json` → `dream`) |
|---|---|---|
| enabled | on (`NEXUS_DREAM=off` disables) | `enabled` |
| distinct memories changed since the last run | ≥ 20 | `threshold` |
| time since the last run finished | ≥ 8 hours | `cooldownHours` |
| time since the last injected prompt | ≥ 60 minutes | `idleMinutes` |

Runs never overlap (`_migrations/dream.lock`; a lock older than an hour is treated as stale).
Each run, including failed and no-op runs, is appended to `_provenance/dream-runs.jsonl` with
every applied change labeled `Added`, `Updated`, or `Removed` and its changed fields' before
and after values. Rolling back an apply report restores memories but keeps the run log.

```sh
nexus dream            # run now (gates bypassed, lock still applies)
nexus dream status     # why a scheduled run is or is not due
nexus dream log -n 5   # recent runs with per-memory before/after changes
```

### Bulk updates: `audit run`

`nexus audit run` brings the whole vault up to date in one command. It repeats
analyze → approve safe → apply until no low-risk, review-free actions remain,
then reports what is left for human review. Each pass is an ordinary plan with
its own snapshot, journal, and apply report.

```sh
nexus audit run                        # preview: what pass 1 would approve, no memory writes
nexus audit run --rehearse --apply     # run every pass on a temporary copy of the vault
nexus audit run --apply                # run every pass on the live vault
nexus audit run --apply --types schema-upgrade,missing-summary   # restrict auto-approval
```

- Only actions that are `risk: low` and not `review_required` are approved
  automatically, the same set as `audit review --approve-safe`. Everything else
  stays pending in the final pass's plan; review it with
  `nexus audit plan <final plan> --pending`.
- Plans are written to `{vault}/_migrations/runs/<timestamp>/pass-N.json`.
- `--rehearse` copies the vault (including the index) to a temporary
  directory, runs there, and deletes it unless `--keep-rehearsal` is given. Run
  it before every live bulk apply.
- The loop stops when a pass has nothing safe to apply, or at `--max-passes`
  (default 5).
- To undo a multi-pass run, roll back each pass's apply report in reverse
  order.

### Verifying afterwards

`nexus audit verify` — also run automatically at the end of a successful apply —
replays historical episodes against current retrieval and reports
`episode_hit_rate` (share of evaluated episodes where at least one linked memory
came back in the top *k*) and `linked_memory_recall` (share of eligible episode
links recalled), plus any `broken_links`. It is read-only. Use it to catch a
migration that quietly degraded recall.

`nexus status` reports the stale-candidate count and the last prune and
audit-apply runs. `nexus status --stale-details` prints the retention or stale
decision for every memory individually.

## Repair playbook

The engine refuses to perform these automatically because each requires a
judgment it cannot make. They are the manual findings.

### The invariant: mutate through the tools, never the files

A memory is a Markdown file **and** a LanceDB row **and** a set of derived
frontmatter fields (`content_sha256`, `content_length`, `summary`). The MCP
tools — `update_memory`, `move_memory`, `supersede_memory`, `delete_memory` —
keep all three consistent. Hand-editing a file with an editor or `sed` leaves
the vector row stale and the checksums wrong, and nothing will tell you.

The one unavoidable exception is [wikilinks](#4-inbound-wikilinks).

### 1. A corrupted body

Rewrite through `update_memory` with the cleaned content — and **regenerate
`summary` in the same call**. The schema upgrade derives `summary` from the
body, so a record whose body was corrupt at upgrade time also has a corrupt
summary, and fixing only the body leaves a garbage summary in every search
result.

Confirm the vector row followed the file by searching for a distinctive phrase
from the repaired text with `similar_memories`.

### 2. Cross-scope duplicates

Supersession cannot cross scopes — `supersedeMemory` rejects it outright —
which is why a global-vs-project pair arrives as `manual`. Decide which scope should survive,
then:

```
move_memory   <loser>  → the keeper's tier
supersede_memory  predecessor=<loser>  successor=<keeper>
```

Record the finding's action ID in `evidence_refs` so the lineage explains
itself later.

### 3. Splitting a compound memory

`supersede_memory` is 1:1 — `supersedeMemory` rejects a predecessor that is
already superseded, so a single record cannot declare N successors.
A 1:N split is therefore recorded as:

1. `save_memory` for each atomic successor, each carrying
   `evidence_refs: ["split from <original-id>", "<action-id>"]`;
2. `update_memory` on the original with `status: archived` and `evidence_refs`
   naming every successor.

Archive rather than delete: the original is the only record of how the pieces
once fit together.

Split on seams the content already has — existing section markers or paragraph
boundaries — rather than inventing a taxonomy.

### 4. Inbound wikilinks

Related memories reference each other as `[[memory-id]]` in body prose. There is
no tool for these, so this is the one case where you edit text directly — do it
through `update_memory` on the *referring* memory rather than writing the file.

Before archiving or splitting anything, find who points at it:

```sh
VAULT=$(nexus config | jq -r .vaultPath)
grep -rl "<memory-id>" "$VAULT"/{global,projects}
```

Repoint those references to the successors first, or the graph is left with
dangling links that the visualizer will draw as nothing at all.

### 5. Successors do not inherit access history

A new memory starts at `access_count: 0` and whatever `weight` you pass. This
matters because prune eligibility combines age, weight, and access history: a
successor carved out of a heavily accessed record does **not** inherit that
record's protection, and can become prune-eligible before it is ever retrieved.

When splitting a high-traffic memory, set successor weights deliberately rather
than accepting the default.

## Worked example

The first end-to-end audit of a live 159-memory vault, and the remediation that
followed:

| | |
|---|---|
| Proposed by `analyze` | 191 actions |
| Mechanically applied | 160 (158 schema upgrades, 1 tag normalization, 1 empty-memory archive) |
| Left for human review | 31 |
| Of those, actually useful | 4 |

The 27 noise findings were the motivation for the Milestone 6 detector work.
Re-running `analyze --no-semantic` against the same corpus afterwards proposed
**3** findings instead of 38 — all three legitimate.

The four real findings resolved as: one corrupted body repaired (its derived
summary was the literal string of its own UUID), four cross-scope duplicates
merged with move-then-supersede, and two genuinely compound records split into
nine atomic successors.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `Vault changed after audit` | A durable memory field changed after the plan, or the plan predates 1.1.0-rc.3 fingerprints — regenerate it; see [what counts as a vault change](#what-counts-as-a-vault-change) |
| `Action … requires manual resolution and cannot be applied automatically` | A `manual` action was approved; reject it instead |
| `The plan has no approved actions to apply` | Only `manual` or `pending` actions remain |
| `Action … is missing approved dependencies` | Approve the `schema-upgrade` the action `depends_on`, or omit `--actions` so dependencies resolve |
| `Supersession cannot cross memory scopes` | Use `move_memory` first — see [cross-scope duplicates](#2-cross-scope-duplicates) |
| `Cannot supersede a superseded memory` | 1:N supersession is not supported — see [splitting a compound memory](#3-splitting-a-compound-memory) |
| Rejected findings return on the next run | Expected; rejections live in the plan file only |
| A repaired memory does not turn up in search | The vector row did not follow — confirm the edit went through `update_memory`, not the file |
