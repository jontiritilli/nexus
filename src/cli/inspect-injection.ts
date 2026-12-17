import type { ContextSection } from '../context.js';
import type { SelectionForm, SelectionMode } from '../selection-types.js';

/** default: what the hook would do now. simulation: model selector forced on. replay: a recorded selection. */
export type InspectionMode = 'default' | 'simulation' | 'replay';

export interface InspectedMemory {
  id: string;
  form: SelectionForm;
  tokens?: number;
  /** Set on replay when the memory changed since delivery. */
  changed?: boolean;
}

export interface InspectionResult {
  mode: InspectionMode;
  /** Selector that ran: model or local ranking. Absent on replay. */
  selectorMode?: SelectionMode;
  fallbackReason?: string;
  selectionId?: string;
  query: string;
  budgetTokens: number;
  actualTokens: number;
  /** Budget minus injected tokens (estimated). */
  unusedTokens: number;
  included: InspectedMemory[];
  /** Offered but not injected. */
  omitted: string[];
  /** Replay only: IDs whose revision differs from the record. */
  changed?: string[];
  /** Replay only: IDs no longer in the vault. */
  missing?: string[];
  /** Replay only: true when the re-render equals the record. */
  parity?: boolean;
  recordedTokens?: number;
  cardLines: number;
  cardTokens: number;
  keywordMatches: Array<{
    id: string;
    summary: string;
    score: number;
    tokens: number;
    included: boolean;
  }>;
  semanticMatches: Array<{
    id: string;
    summary: string;
    score: number;
    tokens: number;
    included: boolean;
  }>;
  filtered: Array<{
    id: string;
    summary: string;
    reason: string;
    details?: string;
  }>;
  sectionTokens: Partial<Record<ContextSection, number>>;
}

export function formatInspection(result: InspectionResult): string {
  const lines: string[] = [];

  lines.push(`Query: "${result.query}"\n`);
  if (result.mode === 'replay') {
    lines.push(`Replay of ${result.selectionId ?? 'selection'} against current memories (estimated tokens)`);
  } else if (result.mode === 'simulation') {
    lines.push('Fresh simulation, model choices may vary (estimated tokens)');
  } else {
    lines.push('Current selection as the hook would run it (estimated tokens)');
  }
  if (result.selectorMode) {
    const why = result.fallbackReason ? ` (fallback: ${result.fallbackReason})` : '';
    lines.push(`Selector: ${result.selectorMode}${why}`);
  }
  const nothing = result.included.length === 0 && result.cardLines === 0;
  lines.push(
    nothing
      ? `Would inject nothing (budget: ${result.budgetTokens})\n`
      : `Would inject ${result.actualTokens} tokens (budget: ${result.budgetTokens}, unused: ${result.unusedTokens})\n`,
  );

  lines.push(`Included (${result.included.length}):`);
  for (const item of result.included) {
    const tokens = item.tokens !== undefined ? `, ${item.tokens} tokens` : '';
    const flag = item.changed ? ' [changed since delivery]' : '';
    lines.push(`  ✓ ${item.id} [${item.form}]${tokens}${flag}`);
  }
  if (result.included.length === 0) lines.push('  (none)');
  lines.push(`Omitted (${result.omitted.length}):`);
  for (const id of result.omitted) lines.push(`  ✗ ${id}`);
  if (result.omitted.length === 0) lines.push('  (none)');
  lines.push('');

  if (result.mode === 'replay') {
    lines.push(`Parity with record: ${result.parity ? 'yes' : 'no'} (recorded ${result.recordedTokens ?? 0} tokens, now ${result.actualTokens})`);
    for (const id of result.changed ?? []) lines.push(`  changed: ${id}`);
    for (const id of result.missing ?? []) lines.push(`  missing: ${id}`);
    lines.push('');
  }

  if (result.cardLines > 0) {
    lines.push(`Core card (${result.cardTokens} tokens, ${result.cardLines} lines):`);
    lines.push(`  ✓ Approved standing directives\n`);
  }

  if (result.keywordMatches.length > 0) {
    lines.push(`Keyword matches (${result.sectionTokens.keyword ?? 0} tokens, ${result.keywordMatches.filter(m => m.included).length} memories):`);
    for (const match of result.keywordMatches) {
      const status = match.included ? '✓' : '✗';
      const reason = match.included ? '' : ' - not delivered';
      lines.push(`  ${status} ${match.id} [score: ${match.score.toFixed(1)}] - ${match.tokens} tokens${reason}`);
      lines.push(`     ${match.summary.slice(0, 80)}${match.summary.length > 80 ? '...' : ''}`);
    }
    lines.push('');
  }

  if (result.semanticMatches.length > 0) {
    lines.push(`Semantic matches (${result.sectionTokens.semantic ?? 0} tokens, ${result.semanticMatches.filter(m => m.included).length} memories):`);
    for (const match of result.semanticMatches) {
      const status = match.included ? '✓' : '✗';
      const reason = match.included ? '' : ' - not delivered';
      lines.push(`  ${status} ${match.id} [score: ${match.score.toFixed(3)}] - ${match.tokens} tokens${reason}`);
      lines.push(`     ${match.summary.slice(0, 80)}${match.summary.length > 80 ? '...' : ''}`);
    }
    lines.push('');
  }

  if (result.filtered.length > 0) {
    lines.push(`Filtered out (${result.filtered.length} memories):`);
    for (const item of result.filtered.slice(0, 10)) {
      lines.push(`  ✗ ${item.id} - ${item.reason}`);
      if (item.details) {
        lines.push(`     ${item.details}`);
      }
    }
    if (result.filtered.length > 10) {
      lines.push(`  ... and ${result.filtered.length - 10} more`);
    }
    lines.push('');
  }

  if (result.keywordMatches.length === 0 && result.semanticMatches.length === 0 && result.filtered.length === 0 && result.included.length === 0) {
    lines.push('No keyword or semantic matches found.\n');
  }

  return lines.join('\n');
}
