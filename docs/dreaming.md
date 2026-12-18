# Dreaming

Dreaming is Nexus's background cleanup pass. When the vault has changed enough and you have been away for a while, it applies the audit's safe repairs on its own and queues everything else for your review.

It is the scheduled form of `nexus audit run --apply`. Every run takes a snapshot, can be rolled back, and is logged field by field.

## What it does

| It does | It does not |
|---|---|
| Apply audit actions that are low risk and need no review (schema upgrades, tag normalization, missing summaries, citation and validation backfills) | Apply audit actions that need a decision (archives, deletes, moves, supersessions) |
| Snapshot the vault before each apply | Delete a memory on the model's say-so |
| Log every changed field with its before and after value | Edit instruction files |
| Leave a review plan for the actions it skipped | Remove or rewrite anything on the first pass over a vault |
| Run `reflect` without a prompt: merge complementary records, contest outdated or conflicting ones | Skip the before-image, journal, or revision recheck |
| Recover interrupted deletes and purge expired before-images | |

Anything it skips stays in the review plan. Review it with `nexus audit plan` and `nexus audit review`.

## When it runs

A SessionStart hook runs `nexus dream --if-due --background`. If the gate passes, a detached run starts and the session is not delayed. If not, nothing happens. There is no clock schedule: dreaming only runs when you open a session.

The gate passes only when all four conditions hold.

| Gate | Default | Fails when |
|---|---|---|
| Enabled | on | `dream.enabled` is false, or `NEXUS_DREAM` is `off`, `0`, or `false` |
| Enough change | 20 memories | fewer distinct memories changed since the last run started |
| Cooldown | 8 hours | the last run finished less than 8 hours ago |
| Idle | 60 minutes | a memory was injected into a session less than 60 minutes ago |

"Idle" means no recent injection. It does not detect that you have left your desk.

`nexus dream status` shows each failing reason. See [Commands](#commands) and [Configuration](#configuration) to check or change these values.

## What a run looks like

1. **Take the lock.** A run creates `_migrations/dream.lock`. If the file exists, another run is active and this one exits quietly. A lock older than an hour is treated as left by a crash and removed.
2. **Recover and purge.** Finish or abandon deletes that a crash interrupted, and purge before-images older than the retention window (30 days by default).
3. **Run the audit.** It repeats analyze, approve the safe actions, and apply, for up to 5 passes, until no safe action remains. Each apply writes a snapshot and a journal.
4. **Reflect.** Run `reflect` with no prompt (see [Autonomous lifecycle](memory-management.md#autonomous-lifecycle)). Merges are validated, locked, journaled, and keep a before-image. Records the model calls outdated become `contested`, never deleted. Contradicting pairs go through conflict resolution. A pair with no winner is flagged and both records stay active.
5. **Record the run.** One line is appended to `_provenance/dream-runs.jsonl`: the trigger, start and end times, status, the number of applied actions, per-memory changes, pending counts by type, and the path to the review plan.
6. **Release the lock.** This happens even when the run failed.

**Later passes are incremental.** Reflect keeps the last reviewed revision of each memory in `_provenance/reflect-state.json` (a derived file: delete it and the next pass reviews everything). A dream pass sends only memories that are new or changed, each with its 3 nearest unchanged neighbors of the same scope and type, found with the local embeddings. Without embeddings, the whole scope and type group is sent. A pass over an unchanged vault makes no model calls. A batch that fails, is truncated, or cannot be parsed records nothing, so its memories are retried next pass. The first pass, a pass after `dream.fullRescanDays` days without a full one, and every manual `nexus reflect` review everything. Each run records the input and output tokens reflect used (`lifecycle.usage` in the run record), and `nexus dream` and `nexus dream log` print them.

**The first pass is conservative.** The first run in which reflect completes over a vault holds merges and content rewrites. Held items are counted and logged, and nothing is written for them. The pass removes nothing, so existing memories are never deleted, rewritten, or merged at rollout. A removal the model proposes for a single record still becomes `contested` with a reason. A conflict between two records is flagged even when a winner exists, because this pass never supersedes existing memories. Later runs merge and rewrite. A run where reflect did not finish does not end the conservative pass. Rehearse it on a copy of the vault first if the vault matters.

**Held rewrites count as reviewed.** Under the incremental state above, a held rewrite is recorded as reviewed. It is not proposed again until the memory changes or the full rescan runs (30 days by default). The `nexus dream` line says so: it reports the held merge and rewrite counts and notes that held rewrites return only on a change or the rescan.

**Conflicts with no winner are flagged, not contested.** When the trust order and the dates cannot pick a winner, both records stay `active` and keep being injected. The pair is written to the lifecycle journal (`_provenance/lifecycle.jsonl`) as a `flag` entry. The entry id is a hash of the sorted pair and the reason, so a later pass over the same pair adds no second entry. The pairs appear in the run record (`lifecycle.conflicts`) and print in `nexus dream` and `nexus dream log` as `conflict, both active: <id> <-> <id>`. A flagged pair stays active until new evidence or a decision of yours resolves it. There is no command to review or clear flags yet.

A failed run does not throw. It is logged with `status: failed` and the error message, so a background run can always be inspected afterward.

## Reading the log

```
nexus dream log          # last 5 runs
nexus dream log -n 20
```

Each run lists its changes per memory as Added, Updated, or Removed, with each changed field shown as `before -> after`. Memory content is shown as a length and a short hash, not the text.

To undo a run, roll back the audit apply it made with `nexus audit rollback <report>`. The report paths are stored in each run's record in `_provenance/dream-runs.jsonl`.

## Commands

| Command | What it does |
|---|---|
| `nexus dream status` | Shows the active settings, how many memories changed since the last run, the last run, and whether a run is due. If not due, it lists every failing gate. |
| `nexus dream` | Runs a pass now and prints the result. It ignores the gate, except that it will not start while another run holds the lock. |
| `nexus dream log` | Shows recent runs with per-memory changes. Newest first. |
| `nexus dream log -n 20` | Shows the last 20 runs instead of 5. |
| `nexus dream --if-due` | Runs only if the gate passes, in the foreground. Silent when not due. |
| `nexus dream --if-due --background` | What the hook runs. If due, starts a detached run and returns at once. Silent when not due. |
| `nexus dream --trigger schedule` | Runs now and records the trigger as `schedule`. Prints nothing. The background launch uses this. |

A run prints one summary line, then one line per changed memory:

```
dream-2026-11-13T18-40-15-341Z [manual] completed: 1 applied, 0 left for review
  Updated 229551d7-de14-5652-b201-6c27d2f0769f (validation-backfill)
    last_validated: null -> "2026-11-13T18:32:04.716Z"
  review: nexus audit plan <path> --pending
```

The `review:` line appears only when actions were skipped. It prints the command that lists them.

## Typical usage

Check whether it will run, and why not:

```
nexus dream status
```

Run it now, then inspect what it changed:

```
nexus dream
nexus dream log -n 1
```

Review what it left for you, using the path from the `review:` line:

```
nexus audit plan <review plan path> --pending
nexus audit review <review plan path> --approve <action ids>
nexus audit apply <review plan path>
```

Undo a run. Each applied pass has a report path in the run record:

```
nexus audit rollback <report path>
```

## Configuration

Settings live under a `dream` key in `~/.nexus/config.json`. Any key you leave out uses its default.

```json
{
  "vaultPath": "~/obsidian/nexus",
  "dream": {
    "enabled": true,
    "threshold": 20,
    "cooldownHours": 8,
    "idleMinutes": 60,
    "fullRescanDays": 30
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch for the gate. A manual `nexus dream` still runs when this is false. |
| `threshold` | `20` | Distinct memories that must change since the last run before one is due. |
| `cooldownHours` | `8` | Hours to wait after the last run finishes. |
| `idleMinutes` | `60` | Minutes with no memory injection before a run may start. |
| `fullRescanDays` | `30` | Days after which the dream pass reviews every memory again, not only changed ones. `0` means never. A negative or non-numeric value falls back to `30`. |

### Changing a setting

There is no `nexus config set`. Edit `~/.nexus/config.json` in an editor, then run `nexus dream status` to confirm the new values. The file is read on every call, so no restart is needed. A running Claude Code session picks up the change on its next hook.

| Goal | Change |
|---|---|
| Run more often | Lower `threshold`, `cooldownHours`, or `idleMinutes`. |
| Run less often | Raise them. |
| Turn it off | Set `"enabled": false`, or set the environment variable `NEXUS_DREAM=off` (also `0` or `false`). |
| Turn it off for one shell | `NEXUS_DREAM=off nexus dream status` shows `enabled: false`. |
| Run once now regardless | `nexus dream`. |

`nexus config` prints the current file. It shows only what is in the file, so it will not list `dream` until you add it. `nexus dream status` shows the settings actually in effect, defaults included.

### Cautions

- **`nexus init --vault <path>` keeps your `dream` block.** It changes only `vaultPath`. Earlier versions replaced the whole file, so a config edited before this fix may need the block re-added.
- **Check the configuration after editing.** Background reads fall back to the default vault path and dream settings when `config.json` fails to parse. Run `nexus config` to check the effective values. `nexus init` reports invalid JSON and asks you to repair the file before retrying.
- **The environment variable only turns dreaming off.** Any other value of `NEXUS_DREAM` is ignored. You cannot turn it on with the variable.

### The hook

`nexus init` adds the SessionStart hook to `~/.claude/settings.json`, after backing up the file. The entry is:

```
nexus dream --if-due --background
```

To remove the hook, delete that entry from `~/.claude/settings.json`. Running `nexus init` again adds it back. To stop runs without editing Claude settings, set `"enabled": false` instead.

## Why it works this way

**Why apply anything automatically?** The audit backfills (citations, validation dates, summaries) are mechanical and have to cover every memory. Waiting for review on each one means they never get done. Limiting auto-apply to low-risk, review-free actions keeps the unreviewed surface small. The apply policy was decided on 2026-11-13 as D1 in [memory-enhancements.md](plans/memory-enhancements.md).

**Why merge automatically?** Complementary records pile up if merging waits on you. Each merge keeps a before-image for 30 days and can be rolled back with `rollbackLifecycleOp`, so the risk is bounded. See the [decision record](decisions/n7-lifecycle.md).

**Why not proposal-only?** Every run would end as a queue for you to clear. The safe actions would pile up with the risky ones, and the risky ones would get less attention.

**Why not apply everything with a run log?** A log shows what happened but does not prevent a bad delete. Deletes need disproof, and model judgment alone only contests a record.

**Why gate on idle time?** A run reads and rewrites memory files. Starting one while a session is injecting context risks the session seeing a half-updated vault. The 60 minute window avoids that.

**Why a change threshold and a cooldown?** Without them, the hook would run a full audit on every session start. The threshold skips runs with nothing to do. The cooldown caps the cost when many changes arrive in a short time.

## Technical notes

- Implementation: `src/dream.ts`. The gate is `checkDreamGate`, the run is `runDream`, and the lock is `acquireDreamLock`.
- Changes counted by the threshold: events of type `created`, `edited`, `feedback`, `merged`, `derived`, `moved`, `superseded`, and `deleted` in `_provenance/events.jsonl`. Reinforcement and decay events are not counted. The count is distinct memory IDs since the last run's `started_at`.
- Idle time is the newest timestamp in the injection metrics (`readMetrics`), not an OS-level idle signal.
- Run directory: `_migrations/runs/<run id>`, where the run ID is `dream-<start time>`. Snapshots, journals, and reports use the same layout as `nexus audit apply`.
- The run applies whatever the audit runner approves as safe. `dream.ts` does not check the risk level itself. An action marked low risk with no review required would be applied.
- A reviewed audit action type never runs here. `project-id-migration`, `policy-migration`, `scope-normalization`, `citation-invalid`, and the duplicate and stale detectors all require review.
- Hook registration: `src/setup.ts` adds the SessionStart command. The setup routine backs up the settings file before changing it.
- Lifecycle steps run through `runLifecycleStart` and `runLifecycleReflect` in `src/dream.ts`. Each run's record in `_provenance/dream-runs.jsonl` carries a `lifecycle` summary.
- Tests: `src/dream.test.ts` covers the gates, the lock, and a real run against a temporary vault.
