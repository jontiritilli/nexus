import type { Memory } from '../vault.js';
import type { ContextSection } from '../context.js';

export interface InspectionResult {
  query: string;
  budgetTokens: number;
  actualTokens: number;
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
  lines.push(`Would inject ${result.actualTokens} tokens (budget: ${result.budgetTokens})\n`);

  if (result.cardLines > 0) {
    lines.push(`Core card (${result.cardTokens} tokens, ${result.cardLines} lines):`);
    lines.push(`  ✓ Approved standing directives\n`);
  }

  if (result.keywordMatches.length > 0) {
    lines.push(`Keyword matches (${result.sectionTokens.keyword ?? 0} tokens, ${result.keywordMatches.filter(m => m.included).length} memories):`);
    for (const match of result.keywordMatches) {
      const status = match.included ? '✓' : '✗';
      const reason = match.included ? '' : ' - omitted (budget)';
      lines.push(`  ${status} ${match.id} [score: ${match.score.toFixed(1)}] - ${match.tokens} tokens${reason}`);
      lines.push(`     ${match.summary.slice(0, 80)}${match.summary.length > 80 ? '...' : ''}`);
    }
    lines.push('');
  }

  if (result.semanticMatches.length > 0) {
    lines.push(`Semantic matches (${result.sectionTokens.semantic ?? 0} tokens, ${result.semanticMatches.filter(m => m.included).length} memories):`);
    for (const match of result.semanticMatches) {
      const status = match.included ? '✓' : '✗';
      const reason = match.included ? '' : ' - omitted (budget)';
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

  if (result.keywordMatches.length === 0 && result.semanticMatches.length === 0 && result.filtered.length === 0) {
    lines.push('No keyword or semantic matches found.\n');
  }

  return lines.join('\n');
}
