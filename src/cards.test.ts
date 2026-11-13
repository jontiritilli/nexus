import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeCards, parseCard, readCard, seedCard, serializeCard, writeCard } from './cards.js';
import { buildContextBlock } from './context.js';
import type { Memory } from './vault.js';

let vault: string;

function memory(id: string, type: Memory['type'], summary: string, overrides: Partial<Memory> = {}): Memory {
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
    content: summary,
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
    ...overrides,
  };
}

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'nexus-cards-'));
});

afterEach(async () => {
  await rm(vault, { recursive: true, force: true });
});

describe('core cards', () => {
  it('round-trips prefixed lines and ignores anything else', () => {
    const card = parseCard('---\nstatus: active\nupdated: 2026-11-13T00:00:00.000Z\n---\n- PREFERENCE: Use pnpm.\n- NOTE: ignored\nprose ignored\n- TRAIT: Direct, short sentences.\n', '');
    expect(card).toMatchObject({ scope: '', status: 'active', lines: [
      { prefix: 'PREFERENCE', text: 'Use pnpm.' },
      { prefix: 'TRAIT', text: 'Direct, short sentences.' },
    ] });
    expect(parseCard(serializeCard(card), '')).toEqual(card);
  });

  it('seeds directive memories for one scope by weight, skipping facts, duplicates, and other scopes', () => {
    const draft = seedCard([
      memory('pref-high', 'preference', 'Never commit without explicit user approval.', { weight: 0.9 }),
      memory('pref-dup', 'preference', 'Never commit without explicit approval from the user.', { weight: 0.8 }),
      memory('pattern-fact', 'pattern', 'The example-cli CLI supports dataset inspection.', { weight: 0.85 }),
      memory('pattern-directive', 'pattern', 'When editing xlsx files, never save in place.', { weight: 0.7 }),
      memory('style', 'style', 'Writing voice: direct, short sentences.', { weight: 0.6 }),
      memory('decision', 'decision', 'Always ship v2.', { weight: 1 }),
      memory('project-pref', 'preference', 'Always run the harness.', { tier: 'project', canonical_project_id: 'mako', weight: 1 }),
      memory('hidden', 'preference', 'Never share the key.', { injection_policy: 'on_request', weight: 1 }),
    ], '', new Date('2026-11-13T00:00:00Z'));

    expect(draft.status).toBe('draft');
    expect(draft.sources).toEqual(['pref-high', 'pattern-directive', 'style']);
    expect(draft.lines.map((line) => line.prefix)).toEqual(['PREFERENCE', 'INSTRUCTION', 'TRAIT']);
    expect(seedCard([memory('project-pref', 'preference', 'Always run the harness.', {
      tier: 'project', canonical_project_id: 'mako',
    })], 'Mako').sources).toEqual(['project-pref']);
  });

  it('injects only approved cards, global before project', async () => {
    await writeCard(vault, { scope: '', status: 'active', updated: 'x', lines: [{ prefix: 'PREFERENCE', text: 'Global rule.' }] });
    await writeCard(vault, { scope: 'mako', status: 'draft', updated: 'x', lines: [{ prefix: 'INSTRUCTION', text: 'Draft rule.' }] });
    expect((await activeCards(vault, 'mako')).map((card) => card.scope)).toEqual(['']);
    await writeCard(vault, { ...(await readCard(vault, 'mako'))!, status: 'active' });
    expect((await activeCards(vault, 'mako')).map((card) => card.scope)).toEqual(['', 'mako']);
  });

  it('renders the card first and caps it at its share of the budget', () => {
    const card = Array.from({ length: 40 }, (_, index) => ({ prefix: 'PREFERENCE', text: `Rule number ${index} with some explanatory words.` }));
    const block = buildContextBlock([memory('m', 'context', 'A retrieved fact.')], { budgetTokens: 400, card });
    expect(block.text.startsWith('[Nexus context]\n\nCore:\n- PREFERENCE: Rule number 0')).toBe(true);
    expect(block.cardLines).toBeGreaterThan(0);
    expect(block.cardLines).toBeLessThan(40);
    expect(block.sectionTokens.card ?? 0).toBeLessThanOrEqual(160);
    expect(block.included).toEqual(['m']);
  });
});
