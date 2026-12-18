import { createHash } from 'crypto';
import { getVaultPath, listMemories, type Memory } from './vault.js';
import { embed, memoryEmbedText, searchSimilar } from './embeddings.js';
import { readReflectState, selectDirty, writeReflectState, type ReflectState } from './reflect-state.js';
import { callClaude, lastLLMFailure, describeLLMFailure, parseLLMJson, resolveModel } from './llm.js';
import { normalizeProjectId } from './project.js';
import { resolveConflict, type ConflictRecord } from './conflict.js';
import { applyLifecycleOp, type LifecycleActor, type LifecycleResult } from './lifecycle.js';
import { memoryRevision } from './revision.js';

const DEFAULT_REFLECT_MODEL = 'claude-sonnet-4-6';
const BATCH_BUDGET_TOKENS = 30_000;
/** Unchanged memories that travel with each changed one (D11). */
export const NEIGHBORS_PER_MEMORY = 3;

function resolveReflectModel(): string {
  return resolveModel(process.env.NEXUS_REFLECT_MODEL, 'sonnet', DEFAULT_REFLECT_MODEL);
}

export interface ConsolidationResult {
  merges: Array<{ ids: string[]; newContent: string; reason: string }>;
  /**
   * Memories the model thinks are outdated or wrong. Lack of support never
   * deletes (N7 D1): applying one marks the memory contested with the reason.
   */
  deletions: Array<{ id: string; reason: string }>;
  updates: Array<{ id: string; newContent: string; reason: string }>;
  /** Pairs of memories that contradict each other. Nexus decides who wins (D4). */
  conflicts?: Array<{ ids: string[]; reason: string }>;
}

function buildReflectPrompt(memories: Memory[]): string {
  const list = memories
    .map(
      (m) =>
        `ID: ${m.id}\nType: ${m.type} | Tier: ${m.tier} | Project: ${m.project || '(global)'}\nCreated: ${m.created || '(unknown)'} | Confidence: ${m.confidence} | Weight: ${m.weight}\nSource: ${m.source ?? '(unknown)'} | Tags: ${m.tags.join(', ')}\nContent: ${m.content}`,
    )
    .join('\n\n---\n\n');

  return `You are reviewing a personal memory vault for a developer.
Below are ${memories.length} memories. Your task:

1. Identify memories that are redundant or say the same thing in different words: suggest merging them
2. Identify memories that are outdated or no longer relevant: suggest removal (they are marked contested for review, never destroyed)
3. Identify memories with vague or unclear content: suggest rewriting for clarity
4. Identify pairs of memories that contradict each other about the same subject: list them as conflicts (do not pick a winner)

Respond ONLY with a JSON object matching this exact schema:
{
  "merges": [
    { "ids": ["id1", "id2"], "newContent": "merged text", "reason": "why merge" }
  ],
  "deletions": [
    { "id": "id1", "reason": "why delete" }
  ],
  "updates": [
    { "id": "id1", "newContent": "improved text", "reason": "why update" }
  ],
  "conflicts": [
    { "ids": ["id1", "id2"], "reason": "how they contradict" }
  ]
}

If nothing needs consolidation, return { "merges": [], "deletions": [], "updates": [], "conflicts": [] }.

MEMORIES:
${list}`;
}

function parseJson(raw: string): ConsolidationResult | null {
  const parsed = parseLLMJson<ConsolidationResult>(raw);
  // Callers index straight into these arrays (plan.merges.length, flatMap over
  // p.merges) with no guards. Whole-string JSON.parse used to make a wrong
  // shape unlikely; the brace-slice candidate can now lift some other valid
  // object out of surrounding prose, so validate before handing it back.
  if (!parsed) return null;
  if (!Array.isArray(parsed.merges)) return null;
  if (!Array.isArray(parsed.deletions)) return null;
  if (!Array.isArray(parsed.updates)) return null;
  if (parsed.conflicts !== undefined && !Array.isArray(parsed.conflicts)) return null;
  return parsed;
}

export function groupByType(memories: Memory[]): Map<string, Memory[]> {
  const groups = new Map<string, Memory[]>();
  for (const m of memories) {
    const arr = groups.get(m.type) ?? [];
    arr.push(m);
    groups.set(m.type, arr);
  }
  return groups;
}

export function groupByScopeAndType(
  memories: Memory[],
): Map<string, Memory[]> {
  const groups = new Map<string, Memory[]>();
  for (const memory of memories) {
    const project = normalizeProjectId(memory.project);
    const key = `${memory.tier}:${project}:${memory.type}`;
    const group = groups.get(key) ?? [];
    group.push(memory);
    groups.set(key, group);
  }
  return groups;
}

export function packBatches(memories: Memory[], budgetTokens: number): Memory[][] {
  const sorted = [...memories].sort((a, b) => {
    const tagsA = a.tags.join(',');
    const tagsB = b.tags.join(',');
    if (tagsA !== tagsB) return tagsA.localeCompare(tagsB);
    return (a.created || '').localeCompare(b.created || '');
  });

  const batches: Memory[][] = [];
  let current: Memory[] = [];
  let currentTokens = 0;

  for (const m of sorted) {
    const tokens = Math.ceil(m.content.length / 4);
    if (current.length > 0 && currentTokens + tokens > budgetTokens) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(m);
    currentTokens += tokens;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function mergePlans(plans: ConsolidationResult[]): ConsolidationResult {
  return {
    merges: plans.flatMap((p) => p.merges),
    deletions: plans.flatMap((p) => p.deletions),
    updates: plans.flatMap((p) => p.updates),
    ...(plans.some((p) => p.conflicts?.length) ? { conflicts: plans.flatMap((p) => p.conflicts ?? []) } : {}),
  };
}

function memoryScope(memory: Memory): string {
  return `${memory.tier}:${normalizeProjectId(memory.project)}:${memory.type}`;
}

/**
 * Reject hallucinated IDs, cross-scope merges, and plans that try to mutate the
 * same memory more than once. Reflection remains proposal-first, but accepted
 * proposals must still be mechanically safe.
 */
export function validatePlan(
  plan: ConsolidationResult,
  memories: Memory[],
): ConsolidationResult {
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const claimed = new Set<string>();
  const validated: ConsolidationResult = {
    merges: [],
    deletions: [],
    updates: [],
  };
  const conflictPairs: Array<{ ids: string[]; reason: string }> = [];

  for (const merge of plan.merges) {
    if (
      !Array.isArray(merge.ids) ||
      !merge.ids.every((id) => typeof id === 'string') ||
      typeof merge.newContent !== 'string'
    ) {
      continue;
    }
    const ids = [...new Set(merge.ids)];
    const members = ids.map((id) => byId.get(id)!);
    if (
      ids.length < 2 ||
      ids.some((id) => !byId.has(id)) ||
      !merge.newContent.trim() ||
      members.some((memory) => memoryScope(memory) !== memoryScope(members[0])) ||
      ids.some((id) => claimed.has(id))
    ) {
      continue;
    }
    ids.forEach((id) => claimed.add(id));
    validated.merges.push({ ...merge, ids });
  }

  for (const deletion of plan.deletions) {
    if (
      typeof deletion.id !== 'string' ||
      !byId.has(deletion.id) ||
      claimed.has(deletion.id)
    ) {
      continue;
    }
    claimed.add(deletion.id);
    validated.deletions.push(deletion);
  }

  for (const update of plan.updates) {
    if (
      typeof update.id !== 'string' ||
      typeof update.newContent !== 'string' ||
      !byId.has(update.id) ||
      claimed.has(update.id) ||
      !update.newContent.trim()
    ) {
      continue;
    }
    claimed.add(update.id);
    validated.updates.push(update);
  }

  const seenPairs = new Set<string>();
  for (const conflict of plan.conflicts ?? []) {
    if (!Array.isArray(conflict?.ids) || !conflict.ids.every((id) => typeof id === 'string')) continue;
    const ids = [...new Set(conflict.ids)];
    const key = [...ids].sort().join('|');
    if (
      ids.length !== 2 ||
      ids.some((id) => !byId.has(id) || claimed.has(id)) ||
      typeof conflict.reason !== 'string' ||
      seenPairs.has(key)
    ) {
      continue;
    }
    seenPairs.add(key);
    conflictPairs.push({ ids, reason: conflict.reason });
  }
  if (conflictPairs.length) validated.conflicts = conflictPairs;

  return validated;
}

function conflictRecord(memory: Memory): ConflictRecord {
  return {
    id: memory.id,
    tier: memory.tier,
    project: memory.canonical_project_id || memory.project || '',
    level: memory.level,
    observer: memory.observer,
    updated_by: memory.updated_by,
    source: memory.source,
    valid_from: memory.valid_from,
    observed_at: memory.observed_at,
  };
}

function planKey(kind: string, parts: unknown): string {
  return `${kind}-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20)}`;
}

export interface ApplyOptions {
  /** Who is acting: the CLI (`reflect`) or the idle-gated dream pass. */
  actor?: Extract<LifecycleActor, 'reflect' | 'dream'>;
  /**
   * Hold merges and content rewrites back (counted and logged, nothing written)
   * and flag conflicts instead of resolving them. Used by the
   * first autonomous pass over a vault that has never been through the
   * lifecycle module, which never removes or rewrites legacy data (the N7
   * backfill rule, D15).
   */
  conservative?: boolean;
  log?: (message: string) => void;
}

export interface ApplySummary {
  merged: number;
  contested: number;
  updated: number;
  superseded: number;
  held: number;
  /** Rewrites a conservative pass counted and logged without writing (D15). */
  heldUpdates: number;
  /** Conflict pairs with no winner that were flagged in the journal, both records left active (D16). */
  flagged: number;
  /**
   * Every no-winner pair seen this pass, newly flagged or already flagged by an
   * earlier pass, so the run summary can list what still needs a decision.
   */
  flags: FlaggedConflict[];
  dropped: number;
}

export interface FlaggedConflict {
  ids: [string, string];
  reason: string;
}

/**
 * Apply a validated plan through the lifecycle module. Every op is rechecked
 * against the revision the plan was made from, so a record edited since is
 * left alone and re-proposed on the next pass.
 */
export async function applyConsolidationPlan(
  plan: ConsolidationResult,
  memories: Memory[],
  opts: ApplyOptions = {},
): Promise<ApplySummary> {
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const actor = opts.actor ?? 'reflect';
  const log = opts.log ?? ((message: string) => console.log(message));
  const ctx = (key: string) => ({ actor, observer: `nexus:${actor === 'dream' ? 'reflect' : actor}`, key });
  const summary: ApplySummary = { merged: 0, contested: 0, updated: 0, superseded: 0, held: 0, heldUpdates: 0, flagged: 0, flags: [], dropped: 0 };
  const note = (result: LifecycleResult) => {
    if (result.status === 'dropped') {
      summary.dropped++;
      log(`  Dropped (${result.reason}): ${result.detail}`);
    }
  };
  const revisions = (ids: string[]) =>
    Object.fromEntries(ids.flatMap((id) => {
      const memory = byId.get(id);
      return memory ? [[id, memoryRevision(memory)]] : [];
    }));

  for (const merge of plan.merges) {
    if (opts.conservative) {
      summary.held++;
      log(`  Held merge [${merge.ids.join(' + ')}] for review (first autonomous pass never removes existing memories).`);
      continue;
    }
    const result = await applyLifecycleOp({
      type: 'merge',
      ids: merge.ids,
      content: merge.newContent,
      reason: merge.reason || 'complementary records',
      expectRevisions: revisions(merge.ids),
    }, ctx(planKey('reflect-merge', [merge.ids, merge.newContent])));
    note(result);
    if (result.status === 'applied') {
      summary.merged++;
      log(`  Merged ${merge.ids.join(' + ')} → ${merge.ids[0]} (op ${result.opId})`);
    }
  }

  for (const deletion of plan.deletions) {
    // D1: the model's belief that a record is wrong is not disproof.
    const target = byId.get(deletion.id);
    const result = await applyLifecycleOp({
      type: 'contest',
      id: deletion.id,
      reason: `reflect proposed removal: ${deletion.reason || 'no reason given'}`,
      evidenceRefs: [deletion.id],
      ...(target ? { expectRevision: memoryRevision(target) } : {}),
    }, ctx(planKey('reflect-contest', [deletion.id, deletion.reason])));
    note(result);
    if (result.status === 'applied' && result.outcome === 'contested') {
      summary.contested++;
      log(`  Contested ${deletion.id}`);
    }
  }

  for (const update of plan.updates) {
    if (opts.conservative) {
      // D15: the record is not written. Reflect state still counts it as reviewed (Part 2).
      summary.heldUpdates++;
      log(`  Held rewrite of ${update.id} for review (first autonomous pass never rewrites existing memories).`);
      continue;
    }
    const target = byId.get(update.id);
    const result = await applyLifecycleOp({
      type: 'update',
      id: update.id,
      patch: { content: update.newContent },
      evidenceRefs: [update.id],
      ...(target ? { expectRevision: memoryRevision(target) } : {}),
    }, ctx(planKey('reflect-update', [update.id, update.newContent])));
    note(result);
    if (result.status === 'applied') {
      summary.updated++;
      log(`  Updated ${update.id}`);
    }
  }

  for (const conflict of plan.conflicts ?? []) {
    const [a, b] = conflict.ids.map((id) => byId.get(id));
    if (!a || !b) continue;
    const verdict = resolveConflict(conflictRecord(a), conflictRecord(b));
    if (verdict.outcome === 'no_conflict' || verdict.outcome === 'scope_override') continue;
    if (verdict.outcome === 'winner' && !opts.conservative) {
      const loser = verdict.loser === a.id ? a : b;
      const result = await applyLifecycleOp({
        type: 'supersede',
        predecessorId: loser.id,
        successorId: verdict.winner,
        reason: `conflict resolved: ${verdict.reason}`,
        evidenceRefs: [loser.id, verdict.winner],
        expectRevision: memoryRevision(loser),
      }, ctx(planKey('reflect-conflict', conflict.ids)));
      note(result);
      if (result.status === 'applied' && result.outcome === 'superseded') {
        summary.superseded++;
        log(`  Resolved conflict: ${verdict.winner} supersedes ${loser.id} (${verdict.reason})`);
      }
      continue;
    }
    // Here the verdict is either no winner (D16) or a winner on the conservative pass, which
    // never supersedes legacy data. Both flag: the records stay active and the pair is journaled.
    const flagReason = verdict.outcome === 'contested'
      ? verdict.reason
      : `a winner exists (${verdict.reason}) but the first autonomous pass never supersedes existing memories`;
    const pair: [string, string] = [a.id, b.id];
    const result = await applyLifecycleOp({
      type: 'flag',
      ids: pair,
      reason: flagReason,
      detail: conflict.reason,
      evidenceRefs: conflict.ids,
      expectRevisions: revisions(conflict.ids),
    }, ctx(planKey('reflect-conflict-flag', conflict.ids)));
    note(result);
    if (result.status === 'applied' || result.status === 'duplicate') {
      summary.flags.push({ ids: [...pair].sort() as [string, string], reason: flagReason });
    }
    if (result.status === 'applied') {
      summary.flagged++;
      log(`  Flagged conflict ${a.id} <-> ${b.id}, both stay active (${flagReason})`);
    } else if (result.status === 'duplicate') {
      log(`  Conflict ${a.id} <-> ${b.id} was already flagged.`);
    }
  }
  return summary;
}

export interface ReflectResult {
  merges: number;
  deletions: number;
  updates: number;
  conflicts: number;
  /** Rewrites a conservative pass held back without writing (D15). */
  heldUpdates?: number;
  /** Merges a conservative pass held back without writing. */
  heldMerges?: number;
  /** Conflict pairs newly flagged this pass: both records stay active (D16). */
  flagged?: number;
  /** Every no-winner pair seen this pass, for the dream run summary. */
  flags?: FlaggedConflict[];
  skipped: boolean;
  /** Model batches attempted. Absent when reflect returned before any call. */
  batches?: number;
  /** Batches that got no usable answer: credential or HTTP failure, truncation, or bad JSON. */
  failedBatches?: number;
  /** `full` reviews every memory, `incremental` only what changed since the last answered pass. */
  mode?: 'full' | 'incremental';
  /** Memories sent for review this pass (changed ones plus their neighbors). */
  reviewed?: number;
  /** Tokens the model calls used, summed across batches. */
  usage?: { inputTokens: number; outputTokens: number };
}

export interface ReflectDeps {
  embed: typeof embed;
  searchSimilar: typeof searchSimilar;
}

/**
 * Pick what to send: every changed memory plus its nearest unchanged memories
 * in the same scope and type. When the vector index or the embedder is
 * unavailable for a group, that whole group goes (the pre-WP-G behavior).
 */
export async function selectReviewSet(
  memories: Memory[],
  dirty: Memory[],
  vaultPath: string,
  deps: Partial<ReflectDeps> = {},
  perMemory = NEIGHBORS_PER_MEMORY,
): Promise<{ selected: Memory[]; fallbackGroups: number }> {
  const resolved: ReflectDeps = { embed, searchSimilar, ...deps };
  const dirtyIds = new Set(dirty.map((memory) => memory.id));
  const selected: Memory[] = [];
  let fallbackGroups = 0;
  for (const [, group] of groupByScopeAndType(memories)) {
    const changed = group.filter((memory) => dirtyIds.has(memory.id));
    if (changed.length === 0) continue;
    const unchanged = new Map(group.filter((memory) => !dirtyIds.has(memory.id)).map((memory) => [memory.id, memory]));
    const chosen = new Map(changed.map((memory) => [memory.id, memory]));
    let fellBack = false;
    if (unchanged.size > 0) {
      try {
        for (const memory of changed) {
          const vector = await resolved.embed(memoryEmbedText(memory));
          const hits = await resolved.searchSimilar(vaultPath, vector, {
            limit: 30 + changed.length,
            type: memory.type,
            tier: memory.tier,
            ...(memory.tier === 'project' ? { project: memory.canonical_project_id || memory.project || '' } : {}),
            visibility: 'automatic',
          });
          // No hits at all means the index is missing or does not cover this scope.
          if (hits.length === 0) { fellBack = true; break; }
          let taken = 0;
          for (const hit of hits) {
            const neighbor = unchanged.get(hit.id);
            if (!neighbor) continue;
            chosen.set(neighbor.id, neighbor);
            if (++taken >= perMemory) break;
          }
        }
      } catch {
        fellBack = true;
      }
    }
    if (fellBack) {
      fallbackGroups++;
      selected.push(...group);
    } else {
      selected.push(...chosen.values());
    }
  }
  return { selected, fallbackGroups };
}

export async function reflect(opts?: {
  dryRun?: boolean;
  type?: string;
  verbose?: boolean;
  /** Who runs it. The dream pass sets `dream`. */
  actor?: ApplyOptions['actor'];
  conservative?: boolean;
  /**
   * Review only memories that are new or changed since the last answered pass
   * (plus neighbors). The dream pass sets it. Manual `nexus reflect` leaves it
   * off and always reviews everything.
   */
  incremental?: boolean;
  deps?: Partial<ReflectDeps>;
  nowMs?: number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}): Promise<ReflectResult> {
  const log = opts?.log ?? ((message: string) => console.log(message));
  const warn = opts?.warn ?? ((message: string) => console.warn(message));
  const memories = await listMemories({
    ...(opts?.type ? { type: opts.type as any } : {}),
    visibility: 'automatic',
  });
  const empty: ReflectResult = { merges: 0, deletions: 0, updates: 0, conflicts: 0, skipped: false };

  if (memories.length === 0) {
    log('No memories to reflect on.');
    return empty;
  }

  const model = resolveReflectModel();
  const vaultPath = await getVaultPath();
  const priorState = await readReflectState(vaultPath);
  const mode: 'full' | 'incremental' = opts?.incremental && priorState ? 'incremental' : 'full';
  const usage = { inputTokens: 0, outputTokens: 0 };
  let failedBatches = 0;

  let toReview = memories;
  if (mode === 'incremental') {
    const dirty = selectDirty(memories, priorState, memoryRevision);
    if (dirty.length === 0) {
      log(`No memories changed since the last reflect pass (${memories.length} reviewed before): no model calls.`);
      await saveState([], new Set());
      return { ...empty, batches: 0, failedBatches: 0, mode, reviewed: 0, usage };
    }
    const { selected, fallbackGroups } = await selectReviewSet(memories, dirty, vaultPath, opts?.deps);
    toReview = selected;
    log(
      `${dirty.length} of ${memories.length} memories are new or changed; reviewing ${selected.length} with their neighbors` +
      `${fallbackGroups ? ` (${fallbackGroups} group(s) sent whole: embeddings unavailable)` : ''}.`,
    );
  }

  // Keep batches within one type and one scope so a model cannot accidentally
  // merge a global preference with a project-specific fact.
  const typeGroups = groupByScopeAndType(toReview);
  const allBatches: Memory[][] = [];
  for (const [, group] of typeGroups) {
    const batches = packBatches(group, BATCH_BUDGET_TOKENS);
    allBatches.push(...batches);
  }

  const totalBatches = allBatches.length;
  log(`Analyzing ${toReview.length} memories in ${totalBatches} batch(es) via Claude (${model})...`);

  const plans: ConsolidationResult[] = [];
  /** Batches that got a usable answer: only these count as reviewed (D13). */
  const answered: Memory[] = [];
  for (let i = 0; i < allBatches.length; i++) {
    const batch = allBatches[i];
    log(`  Batch ${i + 1}/${totalBatches}: ${batch.length} memories`);

    const response = await callClaude({
      model,
      prompt: buildReflectPrompt(batch),
      maxTokens: 8192,
    });

    if (!response) {
      // Reports the actual cause: a 429 or a 500 is not a credential problem.
      // Credential failures name ANTHROPIC_API_KEY / `nexus auth login` via
      // describeLLMFailure().
      warn(`  Batch ${i + 1} skipped: ${describeLLMFailure(lastLLMFailure())}`);
      failedBatches++;
      continue;
    }
    usage.inputTokens += response.usage?.inputTokens ?? 0;
    usage.outputTokens += response.usage?.outputTokens ?? 0;

    if (response.stopReason === 'max_tokens') {
      warn(
        `  Batch ${i + 1} response was truncated (max_tokens). Skipping: re-run with --type to narrow scope.`,
      );
      failedBatches++;
      continue;
    }

    if (opts?.verbose) {
      log(`\n  Batch ${i + 1} response:\n${response.text}\n`);
    }

    const plan = parseJson(response.text);
    if (!plan) {
      console.error(`  Could not parse batch ${i + 1} response as JSON: skipping`);
      if (opts?.verbose) console.error(response.text.slice(0, 500));
      failedBatches++;
      continue;
    }

    plans.push(plan);
    answered.push(...batch);
  }

  /**
   * Record the revision of every memory in an answered batch. A memory the pass
   * itself rewrote or contested is recorded at its new revision, so reflect's
   * own edit is not queued for review again. A dry run records nothing.
   */
  async function saveState(reviewed: Memory[], touched: Set<string>): Promise<void> {
    if (opts?.dryRun) return;
    try {
      const current = new Map((await listMemories({
        ...(opts?.type ? { type: opts.type as any } : {}),
        visibility: 'automatic',
      })).map((memory) => [memory.id, memory]));
      const revisions: Record<string, string> = {};
      // Carry forward what is still present. A type-filtered pass sees only a slice, so keep the rest.
      for (const [id, revision] of Object.entries(priorState?.revisions ?? {})) {
        if (opts?.type || current.has(id)) revisions[id] = revision;
      }
      for (const memory of reviewed) {
        const now = touched.has(memory.id) ? current.get(memory.id) : memory;
        if (now) revisions[memory.id] = memoryRevision(now);
      }
      const fullyAnswered = mode === 'full' && !opts?.type && failedBatches === 0;
      const next: ReflectState = {
        version: 1,
        revisions,
        ...(fullyAnswered
          ? { lastFullAt: new Date(opts?.nowMs ?? Date.now()).toISOString() }
          : priorState?.lastFullAt ? { lastFullAt: priorState.lastFullAt } : {}),
      };
      await writeReflectState(vaultPath, next);
    } catch (error) {
      warn(`  Could not record reflect state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const plan = validatePlan(mergePlans(plans), memories);
  const conflictCount = plan.conflicts?.length ?? 0;
  const totalOps = plan.merges.length + plan.deletions.length + plan.updates.length + conflictCount;
  const meta = { batches: totalBatches, failedBatches, mode, reviewed: toReview.length, usage };

  if (totalOps === 0) {
    log('Nothing to consolidate: vault looks clean.');
    await saveState(answered, new Set());
    return { ...empty, ...meta };
  }

  const counts: ReflectResult = {
    merges: plan.merges.length,
    deletions: plan.deletions.length,
    updates: plan.updates.length,
    conflicts: conflictCount,
    skipped: false,
    ...meta,
  };

  log('\n=== Reflect Plan ===\n');

  if (plan.merges.length) {
    log(`MERGES (${plan.merges.length}):`);
    for (const m of plan.merges) {
      log(`  Merge [${m.ids.join(', ')}] → "${m.newContent.slice(0, 80)}"`);
      log(`    Reason: ${m.reason}`);
    }
  }

  if (plan.deletions.length) {
    log(`\nCONTESTED (${plan.deletions.length}, proposed removals are withheld for review, never deleted):`);
    for (const d of plan.deletions) {
      log(`  Contest ${d.id}`);
      log(`    Reason: ${d.reason}`);
    }
  }

  if (plan.updates.length) {
    log(`\nUPDATES (${plan.updates.length}):`);
    for (const u of plan.updates) {
      const original = memories.find((m) => m.id === u.id);
      if (original) {
        log(`  Update ${u.id}:`);
        log(`    Before: ${original.content.split('\n')[0].slice(0, 80)}`);
        log(`    After:  ${u.newContent.split('\n')[0].slice(0, 80)}`);
        log(`    Reason: ${u.reason}`);
      }
    }
  }

  if (conflictCount) {
    log(`\nCONFLICTS (${conflictCount}):`);
    for (const c of plan.conflicts ?? []) {
      log(`  Conflict [${c.ids.join(', ')}]`);
      log(`    Reason: ${c.reason}`);
    }
  }

  if (opts?.dryRun) {
    log('\n[dry-run] No changes applied.');
    return counts;
  }

  // D8: no prompt. Every op is validated, locked, journaled, and rollbackable.
  const applied = await applyConsolidationPlan(plan, memories, {
    actor: opts?.actor,
    conservative: opts?.conservative,
    log,
  });
  counts.heldUpdates = applied.heldUpdates;
  counts.heldMerges = applied.held;
  counts.flagged = applied.flagged;
  counts.flags = applied.flags;
  // A conservative pass still counts as a review. A held merge or rewrite leaves the record
  // unchanged, so it is recorded at its current revision and is not proposed again until the
  // memory changes or the full rescan runs.
  await saveState(answered, new Set([
    ...plan.merges.flatMap((merge) => merge.ids),
    ...plan.deletions.map((deletion) => deletion.id),
    ...plan.updates.map((update) => update.id),
    ...(plan.conflicts ?? []).flatMap((conflict) => conflict.ids),
  ]));
  log('\nDone.');
  return counts;
}
