import { readFile, writeFile } from 'fs/promises';
import { spawnSync } from 'child_process';
import Anthropic from '@anthropic-ai/sdk';
import { listMemories, getVaultPath, type Memory } from './vault.js';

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

async function callClaude(prompt: string): Promise<string | null> {
  try {
    const client = new Anthropic();
    const response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
    });
    const block = response.content[0];
    if (!block || block.type !== 'text') return null;
    return block.text.trim();
  } catch (e) {
    console.error(`Claude SDK error: ${e}`);
    return null;
  }
}

function parseJson(raw: string): ConsolidationResult | null {
  try {
    // strip markdown code fences if present
    const cleaned = raw.replace(/^```[a-z]*\n?/m, '').replace(/```$/m, '').trim();
    return JSON.parse(cleaned);
  } catch {
    return null;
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
  const vaultPath = await getVaultPath();
  const memories = await listMemories(opts?.type ? { type: opts.type as any } : undefined);

  if (memories.length === 0) {
    console.log('No memories to reflect on.');
    return { merges: 0, deletions: 0, updates: 0, skipped: false };
  }

  console.log(`Analyzing ${memories.length} memories via Claude...`);
  const prompt = buildReflectPrompt(memories);
  const raw = await callClaude(prompt);

  if (!raw) {
    console.error(
      'Claude CLI call failed. Is `claude` installed and authenticated? Try: claude --version',
    );
    return { merges: 0, deletions: 0, updates: 0, skipped: true };
  }

  if (opts?.verbose) {
    console.log('\nClaude response:\n', raw, '\n');
  }

  const plan = parseJson(raw);
  if (!plan) {
    console.error('Could not parse Claude response as JSON. Raw output:');
    console.error(raw.slice(0, 500));
    return { merges: 0, deletions: 0, updates: 0, skipped: true };
  }

  const totalOps = plan.merges.length + plan.deletions.length + plan.updates.length;
  if (totalOps === 0) {
    console.log('Nothing to consolidate — vault looks clean.');
    return { merges: 0, deletions: 0, updates: 0, skipped: false };
  }

  // Print the diff for human review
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
  const { saveMemory, deleteMemory } = await import('./vault.js');

  for (const merge of plan.merges) {
    const primary = memories.find((m) => m.id === merge.ids[0]);
    if (!primary) continue;
    await saveMemory({
      content: merge.newContent,
      type: primary.type,
      tier: primary.tier,
      project: primary.project,
      tags: primary.tags,
      id: primary.id,
      weight: primary.weight,
    });
    for (const id of merge.ids.slice(1)) {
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
    });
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
