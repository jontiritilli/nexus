import { spawnSync } from 'child_process';
import { listMemories, type Memory } from './vault.js';
import { callClaude, lastLLMFailure, describeLLMFailure, parseLLMJson } from './llm.js';

const DEFAULT_REFLECT_MODEL = 'claude-sonnet-4-6';
const BATCH_BUDGET_TOKENS = 30_000;

function resolveReflectModel(): string {
  return process.env.NEXUS_REFLECT_MODEL || DEFAULT_REFLECT_MODEL;
}

interface ConsolidationResult {
  merges: Array<{ ids: string[]; newContent: string; reason: string }>;
  deletions: Array<{ id: string; reason: string }>;
  updates: Array<{ id: string; newContent: string; reason: string }>;
}

function buildReflectPrompt(memories: Memory[]): string {
  const list = memories
    .map(
      (m) =>
        `ID: ${m.id}\nType: ${m.type} | Weight: ${m.weight} | Tags: ${m.tags.join(', ')}\nContent: ${m.content}`,
    )
    .join('\n\n---\n\n');

  return `You are reviewing a personal memory vault for a developer named Jon.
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
  const memories = await listMemories(opts?.type ? { type: opts.type as any } : undefined);

  if (memories.length === 0) {
    console.log('No memories to reflect on.');
    return { merges: 0, deletions: 0, updates: 0, skipped: false };
  }

  const model = resolveReflectModel();

  // Group by type so likely-redundant memories land in the same batch
  const typeGroups = groupByType(memories);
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

  const plan = mergePlans(plans);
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

  // Apply
  const { saveMemory, deleteMemory, getVaultPath } = await import('./vault.js');
  const { logEvent } = await import('./provenance.js');
  const vaultPath = await getVaultPath();

  for (const merge of plan.merges) {
    const primary = memories.find((m) => m.id === merge.ids[0]);
    if (!primary) continue;
    const siblingIds = merge.ids.slice(1);
    await saveMemory({
      content: merge.newContent,
      type: primary.type,
      tier: primary.tier,
      project: primary.project,
      tags: primary.tags,
      id: primary.id,
      weight: primary.weight,
      derived_from: siblingIds,
      provenance: 'suppress',
    });
    logEvent(vaultPath, {
      ts: new Date().toISOString(),
      memory_id: primary.id,
      event: 'merged',
      derived_from: siblingIds,
    }).catch(() => {});
    for (const id of siblingIds) {
      await deleteMemory(id);
    }
    console.log(`  Merged ${merge.ids.join(' + ')} → ${primary.id}`);
  }

  for (const del of plan.deletions) {
    await deleteMemory(del.id);
    console.log(`  Deleted ${del.id}`);
  }

  for (const upd of plan.updates) {
    const original = memories.find((m) => m.id === upd.id);
    if (!original) continue;
    await saveMemory({
      content: upd.newContent,
      type: original.type,
      tier: original.tier,
      project: original.project,
      tags: original.tags,
      id: original.id,
      weight: original.weight,
      provenance: 'suppress',
    });
    logEvent(vaultPath, {
      ts: new Date().toISOString(),
      memory_id: original.id,
      event: 'edited',
      fields: ['content'],
    }).catch(() => {});
    console.log(`  Updated ${upd.id}`);
  }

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
