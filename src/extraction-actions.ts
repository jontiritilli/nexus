import { createHash } from 'crypto';
import {
  MIN_INDUCTIVE_SOURCES,
  cleanCitations,
  defaultInjectionPolicy,
  isMemoryLevel,
  deriveMemorySummary,
  isInjectionPolicyRelaxation,
  isMemoryInjectionPolicy,
  isMemorySensitivity,
  isSensitivityRelaxation,
  type MemoryCitation,
  type MemoryInjectionPolicy,
  type MemoryLevel,
  type MemorySensitivity,
} from './memory-schema.js';
import { sameProject } from './project.js';
import type { Memory, MemoryType, MemoryUpdatePatch } from './vault.js';

const MEMORY_TYPES: MemoryType[] = [
  'preference',
  'pattern',
  'context',
  'style',
  'decision',
];

export interface ExtractedMemoryDraft {
  content: string;
  type: MemoryType;
  title: string;
  confidence: number;
  tags: string[];
  summary: string;
  observed_at: string;
  valid_from?: string;
  expires_at?: string;
  evidence_refs: string[];
  citations?: MemoryCitation[];
  level?: MemoryLevel;
  derived_from?: string[];
  sensitivity: MemorySensitivity;
  injection_policy: MemoryInjectionPolicy;
}

export interface ExtractedEpisode {
  title: string;
  summary: string;
  tags: string[];
}

export type ExtractionAction =
  | { action: 'create'; memory: ExtractedMemoryDraft }
  | { action: 'update'; id: string; patch: MemoryUpdatePatch & { evidence_refs: string[] }; user_stated?: boolean }
  | { action: 'supersede'; id: string; replacement: ExtractedMemoryDraft; user_stated?: boolean }
  /**
   * Withdraw a claim (N7 D1). No `content`: delete the record, which needs an
   * explicit user retraction or a higher-trust `contradicted_by` record, and
   * otherwise only contests it. With `content`: rewrite the record in place
   * without the bad `claim`, keeping its ID.
   */
  | {
    action: 'retract';
    id: string;
    reason: string;
    evidence_refs: string[];
    claim?: string;
    content?: string;
    contradicted_by?: string;
    /** A cited turn is a user turn, so the retraction is the user's own. */
    user_stated?: boolean;
  }
  | { action: 'ignore'; reason: string }
  | { action: 'feedback'; id: string; outcome: ExtractionFeedbackOutcome; evidence_refs: string[]; reason?: string };

export type ExtractionFeedbackOutcome = 'helpful' | 'wrong' | 'stale';

const FEEDBACK_OUTCOMES: ExtractionFeedbackOutcome[] = ['helpful', 'wrong', 'stale'];

export interface ExtractionModelResult {
  actions?: unknown[];
  /** Transitional support for the P0 create-only response shape. */
  memories?: unknown[];
  episode?: ExtractedEpisode | null;
}

export type ValidatedExtractionPlan =
  | {
    ok: true;
    actions: ExtractionAction[];
    episode: ExtractedEpisode | null;
    collapsed: number;
    /** Creates that exactly restate an existing candidate, so they corroborate it instead of saving. */
    restated: Array<{ id: string; evidence_refs: string[] }>;
    /** Feedback verdicts rejected as uncited, unknown, or conflicting. */
    droppedFeedback: number;
  }
  | { ok: false; error: string };

function cleanStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean))];
}

function cleanEvidence(value: unknown, allowed: Set<string>): string[] | null {
  const refs = cleanStrings(value).map((ref) => ref.replace(/^turn:/, ''));
  if (refs.length === 0 || refs.some((ref) => !allowed.has(ref))) return null;
  return refs;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function normalizedContent(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function isTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function candidateInScope(memory: Memory, project: string): boolean {
  return memory.tier === 'global' || (
    memory.tier === 'project' &&
    Boolean(project) &&
    sameProject(memory.canonical_project_id || memory.project, project)
  );
}

/**
 * Derivation is an annotation, so a weak one is normalized rather than failing
 * the plan: unknown source IDs are dropped and an under-supported inductive
 * claim is downgraded (one source: deductive; none: no level).
 */
function normalizeDerivation(
  value: Record<string, unknown>,
  candidateIds: Set<string>,
): { level?: MemoryLevel; derived_from?: string[] } {
  const sources = cleanStrings(value.derived_from).filter((id) => candidateIds.has(id));
  let level = isMemoryLevel(value.level) ? value.level : undefined;
  if (level === 'inductive' && sources.length < MIN_INDUCTIVE_SOURCES) {
    level = sources.length ? 'deductive' : undefined;
  }
  return {
    ...(level ? { level } : {}),
    ...(sources.length ? { derived_from: sources } : {}),
  };
}

function validateDraft(
  raw: unknown,
  allowedEvidence: Set<string>,
  nowIso: string,
  candidateIds: Set<string> = new Set(),
): ExtractedMemoryDraft | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'memory must be an object';
  const value = raw as Record<string, unknown>;
  const content = optionalText(value.content);
  const title = optionalText(value.title);
  if (!content) return 'memory content is required';
  if (!title) return 'memory title is required';
  if (!MEMORY_TYPES.includes(value.type as MemoryType)) return 'memory type is invalid';
  if (
    typeof value.confidence !== 'number' ||
    !Number.isFinite(value.confidence) ||
    value.confidence < 0.5 ||
    value.confidence > 1
  ) return 'memory confidence must be between 0.5 and 1';

  const evidence = cleanEvidence(value.evidence_refs, allowedEvidence);
  if (!evidence) return 'memory evidence_refs must reference current transcript turns';
  const sensitivity = value.sensitivity === undefined
    ? 'normal'
    : isMemorySensitivity(value.sensitivity)
      ? value.sensitivity
      : null;
  if (!sensitivity) return 'memory sensitivity is invalid';
  const injectionPolicy = value.injection_policy === undefined
    ? defaultInjectionPolicy(sensitivity)
    : isMemoryInjectionPolicy(value.injection_policy)
      ? value.injection_policy
      : null;
  if (!injectionPolicy) {
    return value.injection_policy === 'never'
      ? 'memory injection_policy never is retired; use on_request'
      : 'memory injection_policy is invalid';
  }
  if (sensitivity !== 'normal' && injectionPolicy === 'automatic') {
    return 'sensitive memories cannot be automatically injected by extraction';
  }
  const observedAt = optionalText(value.observed_at) ?? nowIso;
  const validFrom = optionalText(value.valid_from);
  const expiresAt = optionalText(value.expires_at);
  if (!isTimestamp(observedAt)) return 'memory observed_at must be a valid timestamp';
  if (validFrom && !isTimestamp(validFrom)) return 'memory valid_from must be a valid timestamp';
  if (expiresAt && !isTimestamp(expiresAt)) return 'memory expires_at must be a valid timestamp';
  if (validFrom && expiresAt && Date.parse(expiresAt) <= Date.parse(validFrom)) {
    return 'memory expires_at must be after valid_from';
  }

  const citations = cleanCitations(value.citations);
  const derivation = normalizeDerivation(value, candidateIds);
  return {
    content,
    type: value.type as MemoryType,
    title,
    confidence: value.confidence,
    tags: cleanStrings(value.tags),
    summary: optionalText(value.summary) ?? deriveMemorySummary(content),
    observed_at: observedAt,
    ...(validFrom ? { valid_from: validFrom } : {}),
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    evidence_refs: evidence,
    ...(citations.length ? { citations } : {}),
    ...derivation,
    sensitivity,
    injection_policy: injectionPolicy,
  };
}

function validatePatch(
  raw: unknown,
  target: Memory,
  allowedEvidence: Set<string>,
): (MemoryUpdatePatch & { evidence_refs: string[] }) | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'update patch must be an object';
  const value = raw as Record<string, unknown>;
  const supportedFields = new Set([
    'content',
    'summary',
    'tags',
    'confidence',
    'observed_at',
    'valid_from',
    'expires_at',
    'evidence_refs',
    'citations',
    'sensitivity',
    'injection_policy',
  ]);
  const unsupportedField = Object.keys(value).find((field) => !supportedFields.has(field));
  if (unsupportedField) return `automatic extraction cannot update ${unsupportedField}`;
  const evidence = cleanEvidence(value.evidence_refs, allowedEvidence);
  if (!evidence) return 'update evidence_refs must reference current transcript turns';
  const patch: MemoryUpdatePatch & { evidence_refs: string[] } = {
    evidence_refs: [...new Set([...target.evidence_refs, ...evidence])],
  };

  if (value.content !== undefined) {
    const content = optionalText(value.content);
    if (!content) return 'updated content cannot be empty';
    patch.content = content;
  }
  if (value.summary !== undefined) {
    const summary = optionalText(value.summary);
    if (!summary) return 'updated summary cannot be empty';
    patch.summary = summary;
  }
  if (value.tags !== undefined) patch.tags = cleanStrings(value.tags);
  if (value.citations !== undefined) {
    const citations = cleanCitations(value.citations);
    // An update may refresh citations but never silently strip them.
    if (citations.length) patch.citations = citations;
  }
  if (value.confidence !== undefined) {
    if (
      typeof value.confidence !== 'number' ||
      !Number.isFinite(value.confidence) ||
      value.confidence < 0.5 ||
      value.confidence > 1
    ) return 'updated confidence must be between 0.5 and 1';
    patch.confidence = value.confidence;
  }
  for (const field of ['observed_at', 'valid_from', 'expires_at'] as const) {
    if (value[field] !== undefined) {
      if (typeof value[field] !== 'string') return `${field} must be a string`;
      if (field === 'observed_at' && !value[field].trim()) return 'observed_at cannot be empty';
      if (value[field] && !isTimestamp(value[field])) return `${field} must be a valid timestamp`;
      patch[field] = value[field];
    }
  }
  if (value.sensitivity !== undefined) {
    if (!isMemorySensitivity(value.sensitivity)) return 'updated sensitivity is invalid';
    if (isSensitivityRelaxation(target.sensitivity, value.sensitivity)) {
      return 'automatic extraction cannot reduce sensitivity';
    }
    patch.sensitivity = value.sensitivity;
  }
  if (value.injection_policy !== undefined) {
    if (!isMemoryInjectionPolicy(value.injection_policy)) {
      return value.injection_policy === 'never'
        ? 'updated injection_policy never is retired; use on_request'
        : 'updated injection_policy is invalid';
    }
    if (isInjectionPolicyRelaxation(target.injection_policy, value.injection_policy)) {
      return 'automatic extraction cannot relax injection policy';
    }
    patch.injection_policy = value.injection_policy;
  }
  const nextSensitivity = patch.sensitivity ?? target.sensitivity;
  const nextInjectionPolicy = patch.injection_policy ?? target.injection_policy;
  if (nextSensitivity !== 'normal' && nextInjectionPolicy === 'automatic') {
    return 'sensitive memories cannot be automatically injected by extraction';
  }
  if (patch.content !== undefined && patch.summary === undefined) {
    patch.summary = deriveMemorySummary(patch.content);
  }

  const meaningfulFields = Object.keys(patch).filter((field) => field !== 'evidence_refs');
  if (meaningfulFields.length === 0) return 'update patch has no knowledge changes';
  return patch;
}

function validateRetraction(
  value: Record<string, unknown>,
  target: Memory,
  allowedEvidence: Set<string>,
  byId: Map<string, Memory>,
): Omit<Extract<ExtractionAction, { action: 'retract' }>, 'action' | 'id' | 'user_stated'> | string {
  const evidence = cleanEvidence(value.evidence_refs, allowedEvidence);
  if (!evidence) return 'retract evidence_refs must reference current transcript turns';
  const reason = optionalText(value.reason);
  if (!reason) return 'retract requires a reason';
  const claim = optionalText(value.claim);
  const content = optionalText(value.content);
  if (value.content !== undefined && !content) return 'retract replacement content cannot be empty';
  if (content !== undefined) {
    if (normalizedContent(content) === normalizedContent(target.content)) {
      return 'retract replacement does not change the memory';
    }
    if (claim && !normalizedContent(target.content).includes(normalizedContent(claim))) {
      return 'retract claim is not part of the memory';
    }
    if (claim && normalizedContent(content).includes(normalizedContent(claim))) {
      return 'retract replacement still contains the retracted claim';
    }
  }
  const contradictedBy = optionalText(value.contradicted_by);
  if (contradictedBy !== undefined) {
    if (contradictedBy === target.id || !byId.has(contradictedBy)) {
      return 'retract contradicted_by must name another available memory';
    }
  }
  return {
    reason,
    evidence_refs: evidence,
    ...(claim ? { claim } : {}),
    ...(content ? { content } : {}),
    ...(contradictedBy ? { contradicted_by: contradictedBy } : {}),
  };
}

function validateEpisode(raw: unknown): ExtractedEpisode | null | string {
  if (raw === null || raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'episode must be an object or null';
  const value = raw as Record<string, unknown>;
  const title = optionalText(value.title);
  const summary = optionalText(value.summary);
  if (!title || !summary) return 'episode requires title and summary';
  return { title, summary, tags: cleanStrings(value.tags) };
}

export function validateExtractionPlan(
  result: ExtractionModelResult,
  context: {
    candidates: Memory[];
    project: string;
    turnIds: string[];
    nowIso: string;
    /** Memories injected during these turns; the only valid feedback targets. */
    injectedIds?: string[];
    /** UUIDs of the user's own turns, to tell a user statement from model-only doubt. */
    userTurnIds?: string[];
  },
): ValidatedExtractionPlan {
  const allowedEvidence = new Set(context.turnIds);
  const candidates = context.candidates.filter((memory) => candidateInScope(memory, context.project));
  const byId = new Map(candidates.map((memory) => [memory.id, memory]));
  const existingContent = new Map(candidates.map((memory) => [normalizedContent(memory.content), memory.id]));
  const userTurns = context.userTurnIds ? new Set(context.userTurnIds) : null;
  const citesUser = (refs: string[]): { user_stated?: boolean } =>
    userTurns ? { user_stated: refs.some((ref) => userTurns.has(ref)) } : {};
  const restated: Array<{ id: string; evidence_refs: string[] }> = [];
  const episode = validateEpisode(result.episode);
  if (typeof episode === 'string') return { ok: false, error: episode };

  let rawActions: unknown[];
  let legacy = false;
  if (Array.isArray(result.actions)) {
    rawActions = result.actions;
  } else if (Array.isArray(result.memories)) {
    legacy = true;
    rawActions = result.memories.map((memory) => ({ action: 'create', memory }));
  } else {
    return { ok: false, error: 'response requires an actions array' };
  }

  const actions: ExtractionAction[] = [];
  const targetedIds = new Set<string>();
  const createdContent = new Set<string>();
  const rawFeedback: Record<string, unknown>[] = [];
  let collapsed = 0;

  for (const [index, raw] of rawActions.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `action ${index} must be an object` };
    }
    const value = raw as Record<string, unknown>;
    if (value.action === 'feedback') {
      rawFeedback.push(value);
      continue;
    }
    if (value.action === 'ignore') {
      actions.push({ action: 'ignore', reason: optionalText(value.reason) ?? 'no durable memory' });
      continue;
    }

    if (value.action === 'create') {
      const rawMemory = legacy
        ? {
            ...(value.memory as Record<string, unknown>),
            evidence_refs: context.turnIds.slice(-1),
          }
        : value.memory;
      const memory = validateDraft(rawMemory, allowedEvidence, context.nowIso, new Set(byId.keys()));
      if (typeof memory === 'string') return { ok: false, error: `action ${index}: ${memory}` };
      const fingerprint = normalizedContent(memory.content);
      const restatedId = existingContent.get(fingerprint);
      if (restatedId !== undefined) {
        restated.push({ id: restatedId, evidence_refs: memory.evidence_refs });
      }
      if (restatedId !== undefined || createdContent.has(fingerprint)) {
        collapsed++;
        continue;
      }
      createdContent.add(fingerprint);
      actions.push({ action: 'create', memory });
      continue;
    }

    if (value.action !== 'update' && value.action !== 'supersede' && value.action !== 'retract') {
      return { ok: false, error: `action ${index} has an invalid action type` };
    }
    const id = optionalText(value.id);
    if (!id || !byId.has(id)) return { ok: false, error: `action ${index} targets an unavailable memory` };
    if (targetedIds.has(id)) return { ok: false, error: `action ${index} targets ${id} more than once` };
    targetedIds.add(id);
    const target = byId.get(id)!;

    if (value.action === 'retract') {
      const retraction = validateRetraction(value, target, allowedEvidence, byId);
      if (typeof retraction === 'string') return { ok: false, error: `action ${index}: ${retraction}` };
      actions.push({ action: 'retract', id, ...retraction, ...citesUser(retraction.evidence_refs) });
      continue;
    }

    if (value.action === 'update') {
      const patch = validatePatch(value.patch, target, allowedEvidence);
      if (typeof patch === 'string') return { ok: false, error: `action ${index}: ${patch}` };
      const cited = cleanEvidence((value.patch as Record<string, unknown>).evidence_refs, allowedEvidence) ?? [];
      actions.push({ action: 'update', id, patch, ...citesUser(cited) });
      continue;
    }

    const replacement = validateDraft(value.replacement, allowedEvidence, context.nowIso, new Set(byId.keys()));
    if (typeof replacement === 'string') return { ok: false, error: `action ${index}: ${replacement}` };
    if (replacement.type !== target.type) {
      return { ok: false, error: `action ${index} changes type during supersession` };
    }
    if (isSensitivityRelaxation(target.sensitivity, replacement.sensitivity)) {
      return { ok: false, error: `action ${index} reduces sensitivity during supersession` };
    }
    if (isInjectionPolicyRelaxation(target.injection_policy, replacement.injection_policy)) {
      return { ok: false, error: `action ${index} relaxes injection policy during supersession` };
    }
    if (normalizedContent(replacement.content) === normalizedContent(target.content)) {
      return { ok: false, error: `action ${index} replacement does not change the memory` };
    }
    const fingerprint = normalizedContent(replacement.content);
    if (createdContent.has(fingerprint)) {
      return { ok: false, error: `action ${index} duplicates another replacement` };
    }
    createdContent.add(fingerprint);
    actions.push({ action: 'supersede', id, replacement, ...citesUser(replacement.evidence_refs) });
  }

  // Feedback is advisory: a bad verdict is dropped rather than failing the
  // plan. Valid verdicts go last so create/supersede action indices, which
  // seed deterministic memory IDs, are unaffected by feedback.
  const injected = new Set(context.injectedIds ?? []);
  const judged = new Set<string>();
  let droppedFeedback = 0;
  for (const value of rawFeedback) {
    const id = optionalText(value.id);
    const outcome = value.outcome as ExtractionFeedbackOutcome;
    const evidence = cleanEvidence(value.evidence_refs, allowedEvidence);
    if (
      !id || !injected.has(id) || judged.has(id) || targetedIds.has(id)
      || !FEEDBACK_OUTCOMES.includes(outcome) || !evidence
    ) {
      droppedFeedback++;
      continue;
    }
    judged.add(id);
    const reason = optionalText(value.reason);
    actions.push({ action: 'feedback', id, outcome, evidence_refs: evidence, ...(reason ? { reason } : {}) });
  }

  return { ok: true, actions, episode, collapsed, restated, droppedFeedback };
}

function uuidFromHex(hex: string): string {
  const chars = hex.slice(0, 32).split('');
  chars[12] = '5';
  chars[16] = ((parseInt(chars[16], 16) & 0x3) | 0x8).toString(16);
  const value = chars.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

export function deterministicExtractionMemoryId(
  transcriptKey: string,
  cursor: string,
  actionIndex: number,
  content: string,
): string {
  const hash = createHash('sha256')
    .update(`${transcriptKey}\0${cursor}\0${actionIndex}\0${normalizedContent(content)}`)
    .digest('hex');
  return uuidFromHex(hash);
}

export function deterministicExtractionFeedbackId(
  transcriptKey: string,
  cursor: string,
  memoryId: string,
  outcome: ExtractionFeedbackOutcome,
): string {
  const hash = createHash('sha256')
    .update(`${transcriptKey}\0${cursor}\0feedback\0${memoryId}\0${outcome}`)
    .digest('hex');
  return `fb-extract-${hash.slice(0, 24)}`;
}

export function deterministicExtractionEpisodeId(
  transcriptKey: string,
  cursor: string,
): string {
  const hash = createHash('sha256').update(`${transcriptKey}\0${cursor}\0episode`).digest('hex');
  return `ep-extract-${hash.slice(0, 24)}`;
}
