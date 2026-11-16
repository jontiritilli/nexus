import {
  VOLATILE_MEMORY_FIELDS,
  readAuditPlan,
  rewriteAuditPlan,
  type AuditAction,
  type AuditMemoryState,
} from './audit-plan.js';

const SUMMARY_WIDTH = 200;
const VALUE_WIDTH = 100;

function clip(text: string, width: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
}

function shortId(id: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(id) ? id.slice(0, 8) : id;
}

function scopeLabel(state: AuditMemoryState): string {
  return `${state.tier === 'project' ? `project/${state.project}` : 'global'} ${state.type}`;
}

function compact(value: unknown): string {
  return clip(value === undefined ? 'none' : JSON.stringify(value), VALUE_WIDTH);
}

// Access bookkeeping and evidence references change on almost every action and say nothing about its purpose.
const IGNORED_FIELDS = new Set<string>([...VOLATILE_MEMORY_FIELDS, 'evidence_refs']);

function fieldChanges(before: AuditMemoryState, after: AuditMemoryState): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const lines: string[] = [];
  for (const key of keys) {
    if (IGNORED_FIELDS.has(key)) continue;
    const left = (before as unknown as Record<string, unknown>)[key];
    const right = (after as unknown as Record<string, unknown>)[key];
    if (JSON.stringify(left) === JSON.stringify(right)) continue;
    lines.push(`${key}: ${compact(left)} -> ${compact(right)}`);
  }
  return lines;
}

/** What approving this action would do, one line per change. */
function effectLines(action: AuditAction): string[] {
  const { mutation } = action;
  if (mutation.kind === 'manual') return [`Needs a change you make by hand: ${mutation.instructions}`];
  if (mutation.kind === 'alias-remove') return [`Removes the project alias ${mutation.alias} -> ${mutation.target || '(empty)'}`];
  const lines: string[] = [];
  for (const id of action.memory_ids) {
    const before = action.before[id];
    const after = action.after[id];
    if (before && after === null) {
      lines.push(`${shortId(id)}  will be deleted`);
      continue;
    }
    if (!before || !after) continue;
    for (const change of fieldChanges(before, after)) lines.push(`${shortId(id)}  ${change}`);
  }
  return lines;
}

function roleOf(action: AuditAction, id: string): string {
  if (action.mutation.kind === 'supersede') {
    if (id === action.mutation.predecessor_id) return 'older ';
    if (id === action.mutation.successor_id) return 'newer ';
  }
  return '';
}

/** The detail lines under an action: why, the memories involved, and the exact change. */
export function describeActionBody(action: AuditAction): string[] {
  const lines = [`Why: ${action.explanation}`];
  const memoryLines = action.memory_ids.flatMap((id) => {
    const state = action.before[id];
    if (!state) return [];
    return [`  ${roleOf(action, id)}${shortId(id)}  ${scopeLabel(state)}: ${clip(state.summary || '(no summary)', SUMMARY_WIDTH)}`];
  });
  if (memoryLines.length) lines.push('Memories:', ...memoryLines);
  const effect = effectLines(action);
  if (effect.length) {
    lines.push(action.mutation.kind === 'manual' ? 'Next step:' : 'If approved:');
    lines.push(...effect.map((line) => `  ${line}`));
  }
  const evidence = action.evidence.filter((line) => !line.endsWith('.md'));
  if (evidence.length) lines.push(`Evidence: ${evidence.slice(0, 4).join('; ')}`);
  return lines;
}

export function describeAction(action: AuditAction): string[] {
  return [
    `${action.action_id}  ${action.action_type}  ${action.risk} risk  confidence ${action.confidence}${action.review_required ? '  review required' : ''}`,
    ...describeActionBody(action).map((line) => `  ${line}`),
  ];
}

export interface WalkIo {
  ask(question: string): Promise<string>;
  print(line: string): void;
}

export interface WalkResult {
  approved: number;
  rejected: number;
  skipped: number;
  /** Actions that need a change by hand; the walk cannot decide them. */
  manual: AuditAction[];
  quit: boolean;
}

const isSafe = (action: AuditAction) => !action.review_required && action.risk === 'low';

async function choose(io: WalkIo, question: string, allowed: string[]): Promise<string> {
  for (;;) {
    const answer = (await io.ask(question)).trim().toLowerCase();
    const match = allowed.find((option) => answer === option || (answer.length > 0 && option.startsWith(answer)));
    if (match) return match;
    io.print(`Choose one of: ${allowed.join(', ')}.`);
  }
}

/**
 * Step through a plan's pending actions and record the decisions in the plan.
 * Low-risk actions that need no review are offered as one batch; everything
 * else is shown one at a time with the memories involved and the exact change.
 * Actions that need a change by hand are listed at the end, never approvable.
 */
export async function walkAuditPlan(planPath: string, io: WalkIo): Promise<WalkResult> {
  const plan = await readAuditPlan(planPath);
  const pending = plan.actions.filter((action) => action.decision === 'pending');
  const manual = pending.filter((action) => action.mutation.kind === 'manual');
  const doable = pending.filter((action) => action.mutation.kind !== 'manual');
  const safe = doable.filter(isSafe);
  let review = doable.filter((action) => !isSafe(action));
  const decisions = new Map<string, 'approved' | 'rejected'>();
  let skipped = 0;
  let quit = false;

  if (safe.length) {
    const byType = new Map<string, number>();
    for (const action of safe) byType.set(action.action_type, (byType.get(action.action_type) ?? 0) + 1);
    io.print(`\n${safe.length} safe change${safe.length === 1 ? '' : 's'} (${[...byType].map(([type, count]) => `${type} x${count}`).join(', ')}):`);
    for (const action of safe) {
      for (const line of effectLines(action)) io.print(`  ${line}`);
    }
    const answer = await choose(io, `\nApprove all ${safe.length}? [y]es, [r]eview one by one, [s]kip: `, ['yes', 'review', 'skip']);
    if (answer === 'yes') for (const action of safe) decisions.set(action.action_id, 'approved');
    else if (answer === 'review') review = [...safe, ...review];
    else skipped += safe.length;
  }

  for (const [index, action] of review.entries()) {
    io.print(`\n[${index + 1}/${review.length}] ${describeAction(action)[0]}`);
    for (const line of describeActionBody(action)) io.print(`  ${line}`);
    const answer = await choose(io, '\n[a]pprove  [r]eject  [s]kip  [q]uit: ', ['approve', 'reject', 'skip', 'quit']);
    if (answer === 'quit') {
      quit = true;
      skipped += review.length - index;
      break;
    }
    if (answer === 'skip') skipped++;
    else decisions.set(action.action_id, answer === 'approve' ? 'approved' : 'rejected');
  }

  if (decisions.size) {
    await rewriteAuditPlan(planPath, {
      ...plan,
      actions: plan.actions.map((action) => ({ ...action, decision: decisions.get(action.action_id) ?? action.decision })),
    });
  }

  return {
    approved: [...decisions.values()].filter((decision) => decision === 'approved').length,
    rejected: [...decisions.values()].filter((decision) => decision === 'rejected').length,
    skipped,
    manual,
    quit,
  };
}
