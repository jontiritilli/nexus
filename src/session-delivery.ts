import { deliveryAction, type DeliveredEntry, type DeliveredForm, type DeliveryAction } from './session-injections.js';
import type { Memory } from './vault.js';
import type { ContextBlock } from './context.js';
import { runSelection } from './context-selector.js';
import type { RunSelectionInput, RunSelectionResult } from './selection-types.js';

export const REFRESH_MARK = ' (updated; replaces earlier text)';
export const UPGRADE_MARK = ' (full text; replaces earlier summary)';

export interface DeliveryPlan {
  /** Memories to offer this turn, in input order: send, refresh and upgrade-candidate. */
  eligible: Memory[];
  /** Action per offered memory. */
  actions: Map<string, DeliveryAction>;
  /** Ids already held in an equivalent form, not offered. */
  skipped: string[];
}

/** Decide, per memory, whether this session needs it sent, corrected, upgraded, or nothing. */
export function planDelivery(
  memories: Memory[],
  delivered: Record<string, DeliveredEntry>,
  revisionOf: (memory: Memory) => string,
): DeliveryPlan {
  const eligible: Memory[] = [];
  const actions = new Map<string, DeliveryAction>();
  const skipped: string[] = [];
  for (const memory of memories) {
    const action = deliveryAction(delivered[memory.id], revisionOf(memory));
    if (action === 'skip') {
      skipped.push(memory.id);
      continue;
    }
    actions.set(memory.id, action);
    eligible.push(memory);
  }
  return { eligible, actions, skipped };
}

/**
 * Marker for a memory whose earlier text is still in the conversation. An
 * upgrade candidate is marked on the assumption it renders in full; it is
 * dropped otherwise.
 */
export function deliveryMark(action: DeliveryAction | undefined): string {
  if (action === 'refresh') return REFRESH_MARK;
  if (action === 'upgrade-candidate') return UPGRADE_MARK;
  return '';
}

/** Upgrade candidates this block would render as a summary again, or omit. */
export function failedUpgrades(block: Pick<ContextBlock, 'summarized' | 'omitted'>, actions: Map<string, DeliveryAction>): string[] {
  return [...block.summarized, ...block.omitted].filter((id) => actions.get(id) === 'upgrade-candidate');
}

export interface DeliveryOutcome {
  /** Entries to record: only ids in the block, with the form actually rendered. */
  delivered: Record<string, DeliveredEntry>;
  refreshed: string[];
  upgraded: string[];
}

export function recordDelivery(
  block: Pick<ContextBlock, 'included' | 'summarized'>,
  actions: Map<string, DeliveryAction>,
  memories: Memory[],
  revisionOf: (memory: Memory) => string,
): DeliveryOutcome {
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const summarized = new Set(block.summarized);
  const delivered: Record<string, DeliveredEntry> = {};
  const refreshed: string[] = [];
  const upgraded: string[] = [];
  for (const id of block.included) {
    const memory = byId.get(id);
    if (!memory) continue;
    const form: DeliveredForm = summarized.has(id) ? 'summary' : 'full';
    delivered[id] = { revision: revisionOf(memory), form };
    const action = actions.get(id);
    if (action === 'refresh') refreshed.push(id);
    else if (action === 'upgrade-candidate' && form === 'full') upgraded.push(id);
  }
  return { delivered, refreshed, upgraded };
}

/**
 * An upgrade is delivered only when it renders in full. Candidates that came
 * out as a summary again (or were omitted) are removed and the block is
 * rebuilt without them, so they cost nothing and leave state unchanged. A
 * model selector is not called twice: its picks are replayed.
 */
export async function withoutFailedUpgrades(
  input: RunSelectionInput,
  selection: RunSelectionResult,
  actions: Map<string, DeliveryAction>,
): Promise<RunSelectionResult> {
  const failed = new Set(failedUpgrades(selection.block, actions));
  if (!failed.size) return selection;
  const memories = input.memories.filter((memory) => !failed.has(memory.id));
  const replayed = selection.mode === 'llm' && selection.rawPicks ? selection.rawPicks.filter((pick) => !failed.has(pick.id)) : undefined;
  const again = await runSelection({
    ...input,
    memories,
    ...(replayed
      ? { enabled: true, provider: async () => ({ picks: replayed, latencyMs: 0 }) }
      : { enabled: false }),
  });
  return {
    ...selection,
    block: again.block,
    fitted: {
      ...again.fitted,
      dropped: [...again.fitted.dropped, ...[...failed].map((id) => ({ id, reason: 'not-picked' as const }))],
    },
  };
}
