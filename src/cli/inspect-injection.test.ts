import { describe, expect, it } from 'vitest';
import { formatInspection, type InspectionResult } from './inspect-injection.js';

const base: InspectionResult = {
  mode: 'default',
  selectorMode: 'local',
  query: 'pnpm',
  budgetTokens: 1000,
  actualTokens: 120,
  unusedTokens: 880,
  included: [{ id: 'a', form: 'full', tokens: 30 }, { id: 'b', form: 'summary', tokens: 10 }],
  omitted: ['c'],
  cardLines: 0,
  cardTokens: 0,
  keywordMatches: [{ id: 'a', summary: 's', score: 12, tokens: 30, included: true }],
  semanticMatches: [],
  filtered: [{ id: 'z', summary: 's', reason: 'relevance floor' }],
  sectionTokens: { keyword: 40 },
};

describe('formatInspection', () => {
  it('reports ids, forms, tokens, and unused allowance in the default mode', () => {
    const out = formatInspection({ ...base, fallbackReason: 'selector disabled' });
    expect(out).toContain('Current selection as the hook would run it (estimated tokens)');
    expect(out).toContain('Selector: local (fallback: selector disabled)');
    expect(out).toContain('unused: 880');
    expect(out).toContain('✓ a [full], 30 tokens');
    expect(out).toContain('✓ b [summary], 10 tokens');
    expect(out).toContain('✗ c');
    expect(out).toContain('Keyword matches');
    expect(out).toContain('Filtered out (1 memories)');
  });

  it('labels a simulation', () => {
    const out = formatInspection({ ...base, mode: 'simulation' });
    expect(out).toContain('Fresh simulation, model choices may vary (estimated tokens)');
  });

  it('shows replay parity, changed, and missing', () => {
    const out = formatInspection({
      ...base,
      mode: 'replay',
      selectionId: 'sel-1',
      parity: false,
      recordedTokens: 100,
      changed: ['a'],
      missing: ['m'],
      included: [{ id: 'a', form: 'full', changed: true }],
    });
    expect(out).toContain('Replay of sel-1');
    expect(out).toContain('Parity with record: no');
    expect(out).toContain('changed: a');
    expect(out).toContain('missing: m');
    expect(out).toContain('[changed since delivery]');
    expect(formatInspection({ ...base, mode: 'replay', parity: true })).toContain('Parity with record: yes');
  });
});
