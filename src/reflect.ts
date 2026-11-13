import { spawnSync } from 'child_process';
import {
  deleteMemory,
  getVaultPath,
  listMemories,
  updateMemory,
  type Memory,
} from './vault.js';
import { callClaude, lastLLMFailure, describeLLMFailure, parseLLMJson, resolveModel } from './llm.js';
import { logEvent } from './provenance.js';
import { normalizeProjectId } from './project.js';

const DEFAULT_REFLECT_MODEL = 'claude-sonnet-4-6';
const BATCH_BUDGET_TOKENS = 30_000;

function resolveReflectModel(): string {
  return resolveModel(process.env.NEXUS_REFLECT_MODEL, 'sonnet', DEFAULT_REFLECT_MODEL);
}

export interface ConsolidationResult {
  merges: Array<{ ids: string[]; newContent: string; reason: string }>;
  deletions: Array<{ id: string; reason: string }>;
  updates: Array<{ id: string; newContent: string; reason: string }>;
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

1. Identify memories that are redundant or say the same thing in different words — suggest merging them
2. Identify memories that are outdated, contradicted by newer ones, or no longer relevant — suggest deleting
3. Identify memories with vague or unclear content — suggest rewriting for clarity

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
  ]
}

If nothing needs consolidation, return { "merges": [], "deletions": [], "updates": [] }.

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

  return validated;
}

export async function applyConsolidationPlan(
  plan: ConsolidationResult,
  memories: Memory[],
): Promise<void> {
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const vaultPath = await getVaultPath();

  for (const merge of plan.merges) {
    const members = merge.ids.map((id) => byId.get(id)).filter(Boolean) as Memory[];
    const primary = members[0];
    if (!primary || members.length < 2) continue;
    const siblingIds = members.slice(1).map((memory) => memory.id);
    const tags = [...new Set(members.flatMap((memory) => memory.tags))];
    const derivedFrom = [
      ...new Set(
        members.flatMap((memory, index) => [
          ...(memory.derived_from ?? []),
          ...(index === 0 ? [] : [memory.id]),
        ]),
      ),
    ].filter((id) => id !== primary.id);

    const updated = await updateMemory(primary.id, {
      content: merge.newContent,
      tags,
      derived_from: derivedFrom,
    }, { observer: 'nexus:reflect' });
    if (!updated) continue;
    await logEvent(vaultPath, {
      ts: new Date().toISOString(),
      memory_id: primary.id,
      event: 'merged',
      derived_from: siblingIds,
    });
    for (const id of siblingIds) await deleteMemory(id);
    console.log(`  Merged ${merge.ids.join(' + ')} → ${primary.id}`);
  }

  for (const deletion of plan.deletions) {
    if (await deleteMemory(deletion.id)) console.log(`  Deleted ${deletion.id}`);
  }

  for (const update of plan.updates) {
    if (await updateMemory(update.id, { content: update.newContent }, { observer: 'nexus:reflect' })) {
      console.log(`  Updated ${update.id}`);
    }
  }
}

export async function reflect(opts?: {
  dryRun?: boolean;
  type?: string;
  verbose?: boolean;
}): Promise<{
  merges: number;
  deletions: number;
  updates: number;
  skipped: boolean;
}> {
  const memories = await listMemories({
    ...(opts?.type ? { type: opts.type as any } : {}),
    visibility: 'automatic',
  });

  if (memories.length === 0) {
    console.log('No memories to reflect on.');
    return { merges: 0, deletions: 0, updates: 0, skipped: false };
  }

  const model = resolveReflectModel();

  // Keep batches within one type and one scope so a model cannot accidentally
  // merge a global preference with a project-specific fact.
  const typeGroups = groupByScopeAndType(memories);
  const allBatches: Memory[][] = [];
  for (const [, group] of typeGroups) {
    const batches = packBatches(group, BATCH_BUDGET_TOKENS);
    allBatches.push(...batches);
  }

  const totalBatches = allBatches.length;
  console.log(`Analyzing ${memories.length} memories in ${totalBatches} batch(es) via Claude (${model})...`);

  const plans: ConsolidationResult[] = [];
  for (let i = 0; i < allBatches.length; i++) {
    const batch = allBatches[i];
    console.log(`  Batch ${i + 1}/${totalBatches}: ${batch.length} memories`);

    const response = await callClaude({
      model,
      prompt: buildReflectPrompt(batch),
      maxTokens: 8192,
    });

    if (!response) {
      // Reports the actual cause — a 429 or a 500 is not a credential problem.
      // Credential failures name ANTHROPIC_API_KEY / `nexus auth login` via
      // describeLLMFailure().
      console.warn(`  Batch ${i + 1} skipped — ${describeLLMFailure(lastLLMFailure())}`);
      continue;
    }

    if (response.stopReason === 'max_tokens') {
      console.warn(
        `  Batch ${i + 1} response was truncated (max_tokens). Skipping — re-run with --type to narrow scope.`,
      );
      continue;
    }

    if (opts?.verbose) {
      console.log(`\n  Batch ${i + 1} response:\n`, response.text, '\n');
    }

    const plan = parseJson(response.text);
    if (!plan) {
      console.error(`  Could not parse batch ${i + 1} response as JSON — skipping`);
      if (opts?.verbose) console.error(response.text.slice(0, 500));
      continue;
    }

    plans.push(plan);
  }

  const plan = validatePlan(mergePlans(plans), memories);
  const totalOps = plan.merges.length + plan.deletions.length + plan.updates.length;

  if (totalOps === 0) {
    console.log('Nothing to consolidate — vault looks clean.');
    return { merges: 0, deletions: 0, updates: 0, skipped: false };
  }

  // Print the unified plan for human review
  console.log('\n=== Reflect Plan ===\n');

  if (plan.merges.length) {
    console.log(`MERGES (${plan.merges.length}):`);
    for (const m of plan.merges) {
      console.log(`  Merge [${m.ids.join(', ')}] → "${m.newContent.slice(0, 80)}"`);
      console.log(`    Reason: ${m.reason}`);
    }
  }

  if (plan.deletions.length) {
    console.log(`\nDELETIONS (${plan.deletions.length}):`);
    for (const d of plan.deletions) {
      console.log(`  Delete ${d.id}`);
      console.log(`    Reason: ${d.reason}`);
    }
  }

  if (plan.updates.length) {
    console.log(`\nUPDATES (${plan.updates.length}):`);
    for (const u of plan.updates) {
      const original = memories.find((m) => m.id === u.id);
      if (original) {
        console.log(`  Update ${u.id}:`);
        console.log(`    Before: ${original.content.split('\n')[0].slice(0, 80)}`);
        console.log(`    After:  ${u.newContent.split('\n')[0].slice(0, 80)}`);
        console.log(`    Reason: ${u.reason}`);
      }
    }
  }

  if (opts?.dryRun) {
    console.log('\n[dry-run] No changes applied.');
    return { merges: plan.merges.length, deletions: plan.deletions.length, updates: plan.updates.length, skipped: false };
  }

  // Prompt for confirmation
  console.log('\nApply these changes? [y/N] ');
  const input = readLineSync();
  if (!input || !['y', 'yes'].includes(input.trim().toLowerCase())) {
    console.log('Aborted. No changes made.');
    return { merges: 0, deletions: 0, updates: 0, skipped: true };
  }

  await applyConsolidationPlan(plan, memories);

  console.log('\nDone.');
  return { merges: plan.merges.length, deletions: plan.deletions.length, updates: plan.updates.length, skipped: false };
}

function readLineSync(): string {
  try {
    const result = spawnSync('bash', ['-c', 'read -r line && echo "$line"'], {
      stdio: ['inherit', 'pipe', 'inherit'],
      encoding: 'utf-8',
      timeout: 30000,
    });
    return result.stdout?.trim() ?? '';
  } catch {
    return '';
  }
}
