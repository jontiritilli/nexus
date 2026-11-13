import { describe, expect, it } from 'vitest';
import { buildContextBlock, estimateTokens } from './context.js';
import type { Memory } from './vault.js';

function memory(id: string, type: Memory['type'], content: string, summary = content.split('\n')[0]): Memory {
  return {
    id,
    type,
    tier: 'global',
    project: '',
    tags: [],
    created: '2026-01-01T00:00:00Z',
    last_accessed: '2026-01-01T00:00:00Z',
    last_decayed: '2026-01-01T00:00:00Z',
    access_count: 0,
    confidence: 1,
    weight: 0.5,
    content,
    filePath: `/tmp/${id}.md`,
    schema_version: 2,
    canonical_project_id: '',
    summary,
    status: 'active',
    supersedes: [],
    observed_at: '2026-01-01T00:00:00Z',
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
  };
}

describe('buildContextBlock', () => {
  it('injects full bodies grouped by type, with indented continuation lines', () => {
    const block = buildContextBlock([
      memory('d1', 'decision', 'Ship v2 endpoints.\nWhy: v1 is permanent.'),
      memory('p1', 'preference', 'Use pnpm.'),
    ]);
    expect(block.text).toBe('[Nexus context]\n\nPreferences:\n- Use pnpm.\n\nDecisions:\n- Ship v2 endpoints.\n  Why: v1 is permanent.');
    expect(block.included).toEqual(['d1', 'p1']);
    expect(block.summarized).toEqual([]);
  });

  it('falls back to the summary, then omits, without exceeding the budget', () => {
    const long = `${'Detailed explanation. '.repeat(200)}`;
    const block = buildContextBlock([
      memory('first', 'context', 'Short and complete.'),
      memory('long', 'context', long, 'Long memory summary.'),
      memory('huge-summary', 'context', long, 'x'.repeat(4000)),
    ], { budgetTokens: 300 });
    expect(block.included).toEqual(['first', 'long']);
    expect(block.summarized).toEqual(['long']);
    expect(block.omitted).toEqual(['huge-summary']);
    expect(block.text).toContain('- Long memory summary.');
    expect(block.tokens).toBeLessThanOrEqual(300);
    expect(estimateTokens(block.text)).toBe(block.tokens);
  });

  it('caps a single entry at its share of the budget and reports section spend', () => {
    const block = buildContextBlock([
      memory('wide', 'pattern', 'w'.repeat(2400), 'Wide pattern summary.'),
      memory('kw', 'pattern', 'Keyword hit.'),
    ], {
      budgetTokens: 1500,
      sources: new Map([['kw', 'keyword']]),
      annotate: (item) => (item.id === 'kw' ? ' (cited code changed; verify)' : ''),
    });
    expect(block.summarized).toEqual(['wide']);
    expect(block.text).toContain('- Keyword hit. (cited code changed; verify)');
    expect(Object.keys(block.sectionTokens).sort()).toEqual(['always-on', 'keyword']);
  });

  it('unwraps legacy JSON message bodies', () => {
    const block = buildContextBlock([memory('legacy', 'context', '[{"text":"Legacy fact.","type":"text"}]', 'Legacy fact.')]);
    expect(block.text).toContain('- Legacy fact.');
    expect(block.text).not.toContain('"type"');
  });
});
