import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hashCard,
  loadSessionInjections,
  pruneSessionInjections,
  resetSessionInjections,
  saveSessionInjections,
} from './session-injections.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-session-'));
  roots.push(dir);
  return dir;
}

describe('session injection state', () => {
  it('starts empty and remembers what was saved', async () => {
    const dir = await makeDir();
    expect(await loadSessionInjections('s1', dir)).toMatchObject({ memoryIds: [] });

    await saveSessionInjections('s1', { memoryIds: ['a', 'b', 'a'], cardHash: 'abc' }, dir);

    const state = await loadSessionInjections('s1', dir);
    expect(state.memoryIds).toEqual(['a', 'b']);
    expect(state.cardHash).toBe('abc');
    expect(await loadSessionInjections('other', dir)).toMatchObject({ memoryIds: [] });
  });

  it('treats a corrupt file as nothing sent, so the worst case is a repeat', async () => {
    const dir = await makeDir();
    await writeFile(join(dir, 's1.json'), '{not json', 'utf-8');
    expect(await loadSessionInjections('s1', dir)).toMatchObject({ memoryIds: [] });
  });

  it('refuses session IDs that could name another file', async () => {
    const dir = await makeDir();
    await saveSessionInjections('../escape', { memoryIds: ['a'] }, dir);
    await saveSessionInjections('a/b', { memoryIds: ['a'] }, dir);
    expect(await readdir(dir)).toEqual([]);
    expect(await loadSessionInjections('../escape', dir)).toMatchObject({ memoryIds: [] });
    expect(await resetSessionInjections('../escape', dir)).toBe(false);
  });

  it('forgets a session on reset', async () => {
    const dir = await makeDir();
    await saveSessionInjections('s1', { memoryIds: ['a'] }, dir);

    expect(await resetSessionInjections('s1', dir)).toBe(true);
    expect(await loadSessionInjections('s1', dir)).toMatchObject({ memoryIds: [] });
    expect(await resetSessionInjections('s1', dir)).toBe(false);
  });

  it('prunes only sessions untouched for longer than the age limit', async () => {
    const dir = await makeDir();
    await saveSessionInjections('old', { memoryIds: ['a'] }, dir);
    await saveSessionInjections('fresh', { memoryIds: ['a'] }, dir);
    const longAgo = new Date(Date.now() - 30 * 86_400_000);
    await utimes(join(dir, 'old.json'), longAgo, longAgo);

    expect(await pruneSessionInjections(dir, { maxAgeMs: 14 * 86_400_000 })).toBe(1);
    expect(await readdir(dir)).toEqual(['fresh.json']);
  });

  it('fingerprints a card by its content, not its object identity', () => {
    const card = [{ prefix: 'PREFERENCE', text: 'Be direct.' }];
    expect(hashCard(card)).toBe(hashCard([{ prefix: 'PREFERENCE', text: 'Be direct.' }]));
    expect(hashCard(card)).not.toBe(hashCard([{ prefix: 'PREFERENCE', text: 'Be brief.' }]));
  });
});
