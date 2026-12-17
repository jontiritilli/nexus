import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendSelection, listSelections, newSelectionId, readSelection } from './selection-log.js';
import type { SelectionRecord } from './selection-types.js';

function rec(id: string): SelectionRecord {
  return {
    selectionId: id,
    ts: '2026-01-01T00:00:00Z',
    query: 'q',
    budgetTokens: 2200,
    semantic: false,
    mode: 'local',
    offered: [{ id: 'm1', revision: 'abc', signals: { keyword: 9 } }],
    delivered: [{ id: 'm1', form: 'full', tokens: 10 }],
    dropped: [],
    repeatsSkipped: [],
    tokens: 10,
    unusedTokens: 2190,
    estimated: true,
  };
}

describe('selection log', () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nexus-sel-'));
    path = join(dir, 'sub', 'selections.jsonl');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('makes short unique ids', () => {
    const ids = new Set(Array.from({ length: 100 }, newSelectionId));
    expect(ids.size).toBe(100);
    for (const id of ids) expect(id).toMatch(/^sel-[0-9a-z]{10}$/);
  });

  it('appends, reads, and lists newest first', async () => {
    await appendSelection(rec('sel-a'), { path });
    await appendSelection(rec('sel-b'), { path });
    expect((await readSelection('sel-a', { path }))?.selectionId).toBe('sel-a');
    expect(await readSelection('sel-zzz', { path })).toBeUndefined();
    expect((await listSelections(10, { path })).map((r) => r.selectionId)).toEqual(['sel-b', 'sel-a']);
    expect(await listSelections(1, { path })).toHaveLength(1);
  });

  it('returns empty for a missing file', async () => {
    expect(await listSelections(5, { path })).toEqual([]);
  });

  it('skips corrupt lines', async () => {
    await appendSelection(rec('sel-a'), { path });
    await appendFile(path, 'not json\n{"half":\n');
    await appendSelection(rec('sel-b'), { path });
    expect((await listSelections(10, { path })).map((r) => r.selectionId)).toEqual(['sel-b', 'sel-a']);
  });

  it('writes with mode 600', async () => {
    await appendSelection(rec('sel-a'), { path });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('prunes to the newest 200 once past 400', async () => {
    for (let i = 0; i < 401; i++) await appendSelection(rec(`sel-${i}`), { path });
    const lines = (await readFile(path, 'utf-8')).trim().split('\n');
    expect(lines).toHaveLength(200);
    expect(JSON.parse(lines[199]!).selectionId).toBe('sel-400');
    expect(JSON.parse(lines[0]!).selectionId).toBe('sel-201');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});
