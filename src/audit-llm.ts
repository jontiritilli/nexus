import { fingerprintVault, stableJson } from './audit-plan.js';
import { sensitiveEvidence, type LlmAuditSuggestion } from './audit.js';
import { callClaude, describeLLMFailure, lastLLMFailure, parseLLMJson, resolveModel, type LLMResponse } from './llm.js';
import { readAllMemories, type Memory } from './vault.js';

const DEFAULT_AUDIT_MODEL = 'claude-sonnet-4-6';
const BATCH_CHARACTER_BUDGET = 24_000;

interface RawSuggestionResponse {
  suggestions?: unknown;
}

export interface LlmAuditOptions {
  model?: string;
  call?: typeof callClaude;
  excludeMemoryIds?: string[];
}

function packMemories(memories: Memory[]): Memory[][] {
  const batches: Memory[][] = [];
  let batch: Memory[] = [];
  let characters = 0;
  for (const memory of memories) {
    const size = Math.min(memory.content.length, 4_000) + 500;
    if (batch.length && characters + size > BATCH_CHARACTER_BUDGET) {
      batches.push(batch);
      batch = [];
      characters = 0;
    }
    batch.push(memory);
    characters += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function promptFor(memories: Memory[]): string {
  const records = memories.map((memory) => ({
    id: memory.id,
    type: memory.type,
    tier: memory.tier,
    project: memory.canonical_project_id || memory.project,
    status: memory.status,
    tags: memory.tags,
    summary: memory.summary,
    content: memory.content.slice(0, 4_000),
  }));
  return `Review these Nexus memories for proposals that deterministic checks cannot safely decide.

Only suggest:
1. compound-memory when one record should be split into atomic facts;
2. prose-supersession when prose implies an old/new relationship that should use lifecycle links;
3. scope-normalization when meaning, rather than file layout, shows the type, tier, or project is wrong.

Every proposal is advisory and will require human review. Use only IDs present below. Cite exact phrases or metadata in evidence. Do not invent facts or corrected content. Return JSON only:
{"suggestions":[{"action_type":"compound-memory|prose-supersession|scope-normalization","memory_ids":["id"],"confidence":0.0,"evidence":["short evidence"],"explanation":"why","instructions":"what a human should decide"}]}

Memories:
${JSON.stringify(records)}`;
}

function parseSuggestions(text: string, allowedIds: Set<string>): LlmAuditSuggestion[] {
  const parsed = parseLLMJson<RawSuggestionResponse>(text);
  if (!parsed || !Array.isArray(parsed.suggestions)) {
    throw new Error('Claude returned an invalid audit suggestion payload.');
  }
  const suggestions: LlmAuditSuggestion[] = [];
  for (const value of parsed.suggestions) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    if (!['compound-memory', 'prose-supersession', 'scope-normalization'].includes(item.action_type as string)) continue;
    if (!Array.isArray(item.memory_ids) || item.memory_ids.length === 0) continue;
    const memoryIds = [...new Set(item.memory_ids.filter((id): id is string => typeof id === 'string' && allowedIds.has(id)))];
    if (memoryIds.length !== item.memory_ids.length) continue;
    if (typeof item.confidence !== 'number' || !Number.isFinite(item.confidence)) continue;
    if (!Array.isArray(item.evidence) || item.evidence.some((entry) => typeof entry !== 'string')) continue;
    if (typeof item.explanation !== 'string' || !item.explanation.trim()) continue;
    if (typeof item.instructions !== 'string' || !item.instructions.trim()) continue;
    suggestions.push({
      action_type: item.action_type as LlmAuditSuggestion['action_type'],
      memory_ids: memoryIds,
      confidence: Math.max(0, Math.min(1, item.confidence)),
      evidence: item.evidence as string[],
      explanation: item.explanation.trim(),
      instructions: item.instructions.trim(),
    });
  }
  return suggestions;
}

export async function requestLlmAuditSuggestions(
  vaultPath: string,
  options: LlmAuditOptions = {},
): Promise<LlmAuditSuggestion[]> {
  const before = await fingerprintVault(vaultPath);
  const excluded = new Set(options.excludeMemoryIds ?? []);
  const memories = (await readAllMemories(vaultPath))
    .filter((memory) =>
      !excluded.has(memory.id) &&
      memory.sensitivity === 'normal' &&
      memory.injection_policy === 'automatic' &&
      sensitiveEvidence(memory.content).length === 0
    )
    .sort((left, right) => left.id.localeCompare(right.id));
  const suggestions: LlmAuditSuggestion[] = [];
  for (const batch of packMemories(memories)) {
    const response: LLMResponse | null = await (options.call ?? callClaude)({
      model: resolveModel(options.model, 'sonnet', DEFAULT_AUDIT_MODEL),
      system: 'You are a conservative memory auditor. Findings are proposals, not mutations. Return valid JSON only.',
      prompt: promptFor(batch),
      maxTokens: 4_096,
    });
    if (!response) throw new Error(describeLLMFailure(lastLLMFailure()));
    suggestions.push(...parseSuggestions(response.text, new Set(batch.map((memory) => memory.id))));
  }
  const after = await fingerprintVault(vaultPath);
  if (after.fingerprint !== before.fingerprint) {
    throw new Error('LLM audit assistance changed the vault; refusing its suggestions.');
  }
  const unique = new Map<string, LlmAuditSuggestion>();
  for (const suggestion of suggestions) unique.set(stableJson(suggestion), suggestion);
  return [...unique.values()];
}
