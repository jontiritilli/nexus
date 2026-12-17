import { describe, expect, it } from 'vitest';
import { revisionOf, runSelection } from './context-selector.js';
import { REFRESH_MARK, UPGRADE_MARK, deliveryMark, planDelivery, recordDelivery, withoutFailedUpgrades } from './session-delivery.js';
import { deliveryAction, mergeDelivered, type DeliveredEntry } from './session-injections.js';
import type { Memory } from './vault.js';

function memory(id: string, content: string, summary = content.split('\n')[0]): Memory {
  return {
    id, type: 'context', tier: 'global', project: '', tags: [],
    created: '2026-01-01T00:00:00Z', last_accessed: '2026-01-01T00:00:00Z', last_decayed: '2026-01-01T00:00:00Z',
    access_count: 0, confidence: 1, weight: 0.5, content, filePath: `/tmp/${id}.md`,
    schema_version: 2, canonical_project_id: '', summary, status: 'active', supersedes: [],
    observed_at: '2026-01-01T00:00:00Z', evidence_refs: [], sensitivity: 'normal', injection_policy: 'automatic',
  };
}

const LONG = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');

/** One turn of the context command, minus I/O. Merges state with the real store's merge logic. */
async function turn(state: Record<string, DeliveredEntry>, memories: Memory[], budgetTokens = 2000, drifted = new Set<string>()) {
  const plan = planDelivery(memories, state, revisionOf);
  const input = {
    query: 'q',
    memories: plan.eligible,
    signals: new Map(),
    sources: new Map(),
    annotate: (m: Memory) => deliveryMark(plan.actions.get(m.id)) + (drifted.has(m.id) ? ' (cited code changed; verify)' : ''),
    budgetTokens,
    enabled: false,
  };
  const selection = await withoutFailedUpgrades(input, await runSelection(input), plan.actions);
  const out = recordDelivery(selection.block, plan.actions, plan.eligible, revisionOf);
  Object.assign(state, mergeDelivered(state, out.delivered));
  return { plan, selection, text: selection.block.text, ...out };
}

describe('planDelivery', () => {
  const a = memory('a', 'alpha body');
  it('sends unknown ids', () => {
    const plan = planDelivery([a], {}, revisionOf);
    expect(plan.actions.get('a')).toBe('send');
    expect(plan.eligible).toEqual([a]);
  });
  it('refreshes on changed or unknown revision', () => {
    expect(planDelivery([a], { a: { revision: 'old', form: 'full' } }, revisionOf).actions.get('a')).toBe('refresh');
    expect(planDelivery([a], { a: {} }, revisionOf).actions.get('a')).toBe('refresh');
  });
  it('offers an upgrade candidate for a delivered summary', () => {
    const plan = planDelivery([a], { a: { revision: revisionOf(a), form: 'summary' } }, revisionOf);
    expect(plan.actions.get('a')).toBe('upgrade-candidate');
    expect(plan.eligible).toEqual([a]);
  });
  it('skips an up to date full delivery', () => {
    const plan = planDelivery([a], { a: { revision: revisionOf(a), form: 'full' } }, revisionOf);
    expect(plan.eligible).toEqual([]);
    expect(plan.skipped).toEqual(['a']);
  });
});

describe('delivery turns', () => {
  it('delivers an edited fact once, then nothing', async () => {
    const state: Record<string, DeliveredEntry> = {};
    const first = await turn(state, [memory('emp', 'Works at Acme')]);
    expect(first.text).toContain('Works at Acme');
    const edited = memory('emp', 'Works at Globex');
    const second = await turn(state, [edited]);
    expect(second.text).toContain(`Works at Globex${REFRESH_MARK}`);
    expect(second.refreshed).toEqual(['emp']);
    const third = await turn(state, [edited]);
    const fourth = await turn(state, [edited]);
    expect(third.selection.block.included).toEqual([]);
    expect(fourth.selection.block.included).toEqual([]);
  });

  it('upgrades a summary to full once', async () => {
    const state: Record<string, DeliveredEntry> = {};
    const m = memory('big', LONG, 'Big summary');
    const first = await turn(state, [m], 100);
    expect(first.delivered.big?.form).toBe('summary');
    const second = await turn(state, [m], 2000);
    expect(second.text).toContain(`${LONG}${UPGRADE_MARK}`);
    expect(second.upgraded).toEqual(['big']);
    expect(state.big?.form).toBe('full');
    const third = await turn(state, [m], 2000);
    expect(third.selection.block.included).toEqual([]);
  });

  it('drops an upgrade candidate that would be a summary again and leaves state alone', async () => {
    const state: Record<string, DeliveredEntry> = {};
    const m = memory('big', LONG, 'Big summary');
    await turn(state, [m], 100);
    const before = { ...state.big };
    const again = await turn(state, [m], 100);
    expect(again.selection.block.included).toEqual([]);
    expect(again.text).not.toContain('Big summary');
    expect(again.delivered).toEqual({});
    expect(state.big).toEqual(before);
  });

  it('delivers a correction that only fits as a summary once', async () => {
    const state: Record<string, DeliveredEntry> = {};
    const v1 = memory('big', `${LONG} old`, 'Big summary');
    await turn(state, [v1], 2000);
    expect(state.big?.form).toBe('full');
    const v2 = memory('big', `${LONG} new`, 'Big summary v2');
    const second = await turn(state, [v2], 100);
    expect(second.refreshed).toEqual(['big']);
    expect(state.big).toEqual({ revision: revisionOf(v2), form: 'summary' });
    expect(deliveryAction(state.big, revisionOf(v2))).toBe('upgrade-candidate');
    const third = await turn(state, [v2], 100);
    expect(third.plan.actions.get('big')).toBe('upgrade-candidate');
    expect(third.refreshed).toEqual([]);
  });

  it('never downgrades a delivered full at the same revision', () => {
    const merged = mergeDelivered({ a: { revision: 'r', form: 'full' } }, { a: { revision: 'r', form: 'summary' } });
    expect(merged.a).toEqual({ revision: 'r', form: 'full' });
  });

  it('refreshes a summary-only edit once', async () => {
    const state: Record<string, DeliveredEntry> = {};
    await turn(state, [memory('a', 'same body', 'old summary')]);
    const edited = memory('a', 'same body', 'new summary');
    const second = await turn(state, [edited]);
    expect(second.refreshed).toEqual(['a']);
    expect((await turn(state, [edited])).selection.block.included).toEqual([]);
  });

  it('ignores metadata-only touches', async () => {
    const state: Record<string, DeliveredEntry> = {};
    const m = memory('a', 'body');
    await turn(state, [m]);
    const touched = { ...m, access_count: 9, last_accessed: '2026-06-01T00:00:00Z' };
    expect((await turn(state, [touched])).selection.block.included).toEqual([]);
  });

  it('does not record budget-omitted ids and keeps them eligible', async () => {
    const state: Record<string, DeliveredEntry> = {};
    const m = memory('a', LONG, 'A summary that is also fairly long '.repeat(10));
    const first = await turn(state, [m], 30);
    expect(first.selection.block.omitted).toEqual(['a']);
    expect(state.a).toBeUndefined();
    const second = await turn(state, [m], 2000);
    expect(second.selection.block.included).toEqual(['a']);
  });

  it('refreshes each legacy id exactly once', async () => {
    const state: Record<string, DeliveredEntry> = { a: {}, b: {} };
    const mems = [memory('a', 'alpha'), memory('b', 'beta')];
    const first = await turn(state, mems);
    expect(first.refreshed.sort()).toEqual(['a', 'b']);
    expect((await turn(state, mems)).selection.block.included).toEqual([]);
  });

  it('composes the update mark with the drift marker', async () => {
    const state: Record<string, DeliveredEntry> = { a: { revision: 'old', form: 'full' } };
    const result = await turn(state, [memory('a', 'alpha')], 2000, new Set(['a']));
    expect(result.text).toContain(`alpha${REFRESH_MARK} (cited code changed; verify)`);
  });

  it('marks sends with nothing', () => {
    expect(deliveryMark('send')).toBe('');
    expect(deliveryMark(undefined)).toBe('');
  });
});
