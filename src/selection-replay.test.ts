import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildContextBlock } from './context.js';
import { revisionOf } from './context-selector.js';
import { replaySelection } from './selection-replay.js';
import type { SelectionForm, SelectionRecord } from './selection-types.js';
import * as vault from './vault.js';
import type { Memory } from './vault.js';

function memory(id: string, type: Memory['type'], content: string, summary = content.split('\n')[0]): Memory {
  return {
    id, type, tier: 'global', project: '', tags: [],
    created: '2026-01-01T00:00:00Z', last_accessed: '2026-01-01T00:00:00Z', last_decayed: '2026-01-01T00:00:00Z',
    access_count: 0, confidence: 1, weight: 0.5, content, filePath: `/tmp/${id}.md`,
    schema_version: 2, canonical_project_id: '', summary, status: 'active', supersedes: [],
    observed_at: '2026-01-01T00:00:00Z', evidence_refs: [], sensitivity: 'normal', injection_policy: 'automatic',
  };
}

function recordFor(mems: Memory[], forms: Record<string, SelectionForm>, budgetTokens = 400): SelectionRecord {
  const fm = new Map(Object.entries(forms));
  const block = buildContextBlock([...fm.keys()].map((id) => mems.find((m) => m.id === id) as Memory), { budgetTokens, forms: fm });
  return {
    selectionId: 'sel-test',
    ts: '2026-01-01T00:00:00Z',
    query: 'q',
    budgetTokens,
    semantic: false,
    mode: 'llm',
    offered: mems.map((m) => ({ id: m.id, revision: revisionOf(m), signals: { keyword: 10 } })),
    delivered: block.included.map((id) => ({ id, form: block.summarized.includes(id) ? 'summary' : 'full', tokens: 0 })),
    dropped: [],
    repeatsSkipped: [],
    tokens: block.tokens,
    unusedTokens: budgetTokens - block.tokens,
    estimated: true,
  };
}

describe('replaySelection', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nexus-replay-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const base = () => [
    memory('a', 'preference', 'Use pnpm for installs.'),
    memory('b', 'decision', 'Ship v2.\nWhy: v1 is permanent.', 'Ship v2 endpoints'),
    memory('c', 'pattern', 'Not selected.'),
  ];

  it('matches the record when nothing changed', async () => {
    const mems = base();
    const record = recordFor(mems, { b: 'summary', a: 'full' });
    const result = await replaySelection(record, { memories: new Map(mems.map((m) => [m.id, m])) });
    expect(result.parity).toBe(true);
    expect(result.delivered).toEqual([{ id: 'b', form: 'summary' }, { id: 'a', form: 'full' }]);
    expect(result.omitted).toEqual(['c']);
    expect(result.items.map((i) => i.status)).toEqual(['delivered', 'delivered', 'omitted']);
    expect(result.tokens).toBe(record.tokens);
    expect(result.unusedTokens).toBe(record.unusedTokens);
  });

  it('flags a changed revision and breaks parity', async () => {
    const mems = base();
    const record = recordFor(mems, { a: 'full' });
    const edited = new Map(mems.map((m) => [m.id, m]));
    edited.set('a', { ...mems[0], content: 'Use npm for installs.' });
    const result = await replaySelection(record, { memories: edited });
    expect(result.parity).toBe(false);
    expect(result.changed).toEqual(['a']);
    expect(result.items[0].status).toBe('changed');
  });

  it('flags a missing memory and breaks parity', async () => {
    const mems = base();
    const record = recordFor(mems, { a: 'full', b: 'full' });
    const current = new Map(mems.map((m) => [m.id, m]));
    current.delete('b');
    const result = await replaySelection(record, { memories: current });
    expect(result.parity).toBe(false);
    expect(result.missing).toEqual(['b']);
    expect(result.items.find((i) => i.id === 'b')?.status).toBe('missing');
    expect(result.delivered.map((d) => d.id)).toEqual(['a']);
  });

  it('is read-only', async () => {
    const touch = vi.spyOn(vault, 'touchMemory');
    const mems = base();
    const record = recordFor(mems, { a: 'full' });
    const before = await readdir(dir);
    await replaySelection(record, { memories: new Map(mems.map((m) => [m.id, m])) });
    expect(touch).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual(before);
  });
});

describe('selection records with delivery fields', () => {
  it('replays a record that carries refreshed and upgraded ids', async () => {
    const a = memory('a', 'context', 'alpha');
    const record = { ...recordFor([a], { a: 'full' }), refreshed: ['a'], upgraded: [] };
    const replay = await replaySelection(record, { memories: new Map([['a', a]]) });
    expect(replay.delivered).toEqual([{ id: 'a', form: 'full' }]);
  });
});
