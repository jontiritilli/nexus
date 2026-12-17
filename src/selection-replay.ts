import { buildContextBlock, type ContextBlock } from './context.js';
import { revisionOf } from './context-selector.js';
import type { ContextSection } from './context.js';
import type { SelectionForm, SelectionRecord } from './selection-types.js';
import type { Memory } from './vault.js';

export type ReplayStatus = 'delivered' | 'omitted' | 'changed' | 'missing';

export interface ReplayItem {
  id: string;
  status: ReplayStatus;
  /** Form rendered now. Absent for omitted and missing memories. */
  form?: SelectionForm;
  /** Form recorded at delivery, when the memory was delivered then. */
  recordedForm?: SelectionForm;
}

export interface ReplayOptions {
  /** Current memories by ID. Replay never reads the vault itself. */
  memories: Map<string, Memory>;
  card?: Array<{ prefix: string; text: string }>;
  annotate?: (memory: Memory) => string;
  /** Defaults to the recorded budget. */
  budgetTokens?: number;
  sources?: Map<string, ContextSection>;
}

export interface ReplayResult {
  selectionId: string;
  budgetTokens: number;
  /** One entry per offered ID, in offered order. */
  items: ReplayItem[];
  /** Rendered now, in recorded order. */
  delivered: Array<{ id: string; form: SelectionForm }>;
  omitted: string[];
  changed: string[];
  missing: string[];
  block: ContextBlock;
  tokens: number;
  unusedTokens: number;
  recordedTokens: number;
  /** True only when ids, forms, and tokens equal the record and no revision changed. */
  parity: boolean;
  estimated: true;
}

/**
 * Re-render a recorded selection against current memories with the same
 * render path as delivery. Pure: no vault, session, or log writes.
 */
export async function replaySelection(record: SelectionRecord, opts: ReplayOptions): Promise<ReplayResult> {
  const budgetTokens = opts.budgetTokens ?? record.budgetTokens;
  const forms = new Map<string, SelectionForm>();
  const ordered: Memory[] = [];
  for (const d of record.delivered) {
    const memory = opts.memories.get(d.id);
    if (!memory) continue;
    forms.set(d.id, d.form);
    ordered.push(memory);
  }
  const block = buildContextBlock(ordered, {
    budgetTokens,
    forms,
    ...(opts.sources ? { sources: opts.sources } : {}),
    ...(opts.annotate ? { annotate: opts.annotate } : {}),
    ...(opts.card ? { card: opts.card } : {}),
  });

  const included = new Set(block.included);
  const summarized = new Set(block.summarized);
  const recorded = new Map(record.delivered.map((d) => [d.id, d.form]));
  const changed: string[] = [];
  const missing: string[] = [];
  const omitted: string[] = [];
  const items: ReplayItem[] = [];
  for (const offer of record.offered) {
    const memory = opts.memories.get(offer.id);
    const recordedForm = recorded.get(offer.id);
    const base = recordedForm ? { recordedForm } : {};
    if (!memory) {
      missing.push(offer.id);
      items.push({ id: offer.id, status: 'missing', ...base });
      continue;
    }
    const form: SelectionForm | undefined = included.has(offer.id) ? (summarized.has(offer.id) ? 'summary' : 'full') : undefined;
    if (revisionOf(memory) !== offer.revision) {
      changed.push(offer.id);
      items.push({ id: offer.id, status: 'changed', ...(form ? { form } : {}), ...base });
    } else if (form) {
      items.push({ id: offer.id, status: 'delivered', form, ...base });
    } else {
      omitted.push(offer.id);
      items.push({ id: offer.id, status: 'omitted', ...base });
    }
  }

  const delivered = block.included.map((id) => ({ id, form: (summarized.has(id) ? 'summary' : 'full') as SelectionForm }));
  const sameDelivery =
    delivered.length === record.delivered.length &&
    delivered.every((d, i) => d.id === record.delivered[i]?.id && d.form === record.delivered[i]?.form);
  return {
    selectionId: record.selectionId,
    budgetTokens,
    items,
    delivered,
    omitted,
    changed,
    missing,
    block,
    tokens: block.tokens,
    unusedTokens: Math.max(0, budgetTokens - block.tokens),
    recordedTokens: record.tokens,
    parity: sameDelivery && block.tokens === record.tokens && changed.length === 0 && missing.length === 0,
    estimated: true,
  };
}
