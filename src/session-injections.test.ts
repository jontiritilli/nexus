import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deliveryAction,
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
    expect(await loadSessionInjections('s1', dir)).toMatchObject({ delivered: {}, memoryIds: [] });

    await saveSessionInjections('s1', { delivered: { a: { revision: 'r1', form: 'full' }, b: { revision: 'r2', form: 'summary' } }, cardHash: 'abc' }, dir);

    const state = await loadSessionInjections('s1', dir);
    expect(state.version).toBe(2);
    expect(state.delivered).toEqual({ a: { revision: 'r1', form: 'full' }, b: { revision: 'r2', form: 'summary' } });
    expect(state.memoryIds).toEqual(['a', 'b']);
    expect(state.cardHash).toBe('abc');
    expect(await loadSessionInjections('other', dir)).toMatchObject({ memoryIds: [] });
    const onDisk = JSON.parse(await readFile(join(dir, 's1.json'), 'utf-8'));
    expect(onDisk.version).toBe(2);
    expect(onDisk.memoryIds).toEqual(['a', 'b']);
  });

  it('loads an old ID-only file as unknown entries', async () => {
    const dir = await makeDir();
    await writeFile(join(dir, 's1.json'), JSON.stringify({ memoryIds: ['a', 'b', 7], cardHash: 'h', updatedAt: 'x' }), 'utf-8');
    const state = await loadSessionInjections('s1', dir);
    expect(state.delivered).toEqual({ a: {}, b: {} });
    expect(state.memoryIds).toEqual(['a', 'b']);
    expect(state.cardHash).toBe('h');
  });

  it('treats a corrupt file as nothing sent, so the worst case is a repeat', async () => {
    const dir = await makeDir();
    await writeFile(join(dir, 's1.json'), '{not json', 'utf-8');
    expect(await loadSessionInjections('s1', dir)).toMatchObject({ delivered: {}, memoryIds: [] });
  });

  it('refuses session IDs that could name another file', async () => {
    const dir = await makeDir();
    await saveSessionInjections('../escape', { delivered: { a: {} } }, dir);
    await saveSessionInjections('a/b', { delivered: { a: {} } }, dir);
    expect(await readdir(dir)).toEqual([]);
    expect(await loadSessionInjections('../escape', dir)).toMatchObject({ memoryIds: [] });
    expect(await resetSessionInjections('../escape', dir)).toBe(false);
  });

  it('forgets a session on reset', async () => {
    const dir = await makeDir();
    await saveSessionInjections('s1', { delivered: { a: { revision: 'r' } } }, dir);

    expect(await resetSessionInjections('s1', dir)).toBe(true);
    expect(await loadSessionInjections('s1', dir)).toMatchObject({ memoryIds: [] });
    expect(await resetSessionInjections('s1', dir)).toBe(false);
  });

  it('prunes old sessions and stale lock files only', async () => {
    const dir = await makeDir();
    await saveSessionInjections('old', { delivered: { a: {} } }, dir);
    await saveSessionInjections('fresh', { delivered: { a: {} } }, dir);
    const longAgo = new Date(Date.now() - 30 * 86_400_000);
    await utimes(join(dir, 'old.json'), longAgo, longAgo);
    await writeFile(join(dir, 'dead.json.lock'), '', 'utf-8');
    await utimes(join(dir, 'dead.json.lock'), longAgo, longAgo);
    await writeFile(join(dir, 'live.json.lock'), '', 'utf-8');

    expect(await pruneSessionInjections(dir, { maxAgeMs: 14 * 86_400_000 })).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(['fresh.json', 'live.json.lock']);
  });

  it('fingerprints a card by its content, not its object identity', () => {
    const card = [{ prefix: 'PREFERENCE', text: 'Be direct.' }];
    expect(hashCard(card)).toBe(hashCard([{ prefix: 'PREFERENCE', text: 'Be direct.' }]));
    expect(hashCard(card)).not.toBe(hashCard([{ prefix: 'PREFERENCE', text: 'Be brief.' }]));
  });
});

describe('deliveryAction', () => {
  it.each([
    [undefined, 'r1', 'send'],
    [{}, 'r1', 'refresh'],
    [{ form: 'full' as const }, 'r1', 'refresh'],
    [{ revision: 'r0', form: 'full' as const }, 'r1', 'refresh'],
    [{ revision: 'r0', form: 'summary' as const }, 'r1', 'refresh'],
    [{ revision: 'r1', form: 'summary' as const }, 'r1', 'upgrade-candidate'],
    [{ revision: 'r1', form: 'full' as const }, 'r1', 'skip'],
    [{ revision: 'r1' }, 'r1', 'skip'],
  ])('entry %j at %s gives %s', (entry, revision, expected) => {
    expect(deliveryAction(entry, revision)).toBe(expected);
  });
});

describe('merging saves', () => {
  it('lets full beat summary and never downgrades', async () => {
    const dir = await makeDir();
    await saveSessionInjections('s', { delivered: { a: { revision: 'r1', form: 'summary' } } }, dir);
    await saveSessionInjections('s', { delivered: { a: { revision: 'r1', form: 'full' } } }, dir);
    expect((await loadSessionInjections('s', dir)).delivered.a).toEqual({ revision: 'r1', form: 'full' });
    await saveSessionInjections('s', { delivered: { a: { revision: 'r1', form: 'summary' } } }, dir);
    expect((await loadSessionInjections('s', dir)).delivered.a).toEqual({ revision: 'r1', form: 'full' });
  });

  it('replaces a stored full with a newer revision delivered as a summary', async () => {
    const dir = await makeDir();
    await saveSessionInjections('s', { delivered: { a: { revision: 'r1', form: 'full' } } }, dir);
    await saveSessionInjections('s', { delivered: { a: { revision: 'r2', form: 'summary' } } }, dir);
    const entry = (await loadSessionInjections('s', dir)).delivered.a;
    expect(entry).toEqual({ revision: 'r2', form: 'summary' });
    expect(deliveryAction(entry, 'r2')).toBe('upgrade-candidate');
  });

  it('keeps a known revision over a revision-less incoming entry', async () => {
    const dir = await makeDir();
    await saveSessionInjections('s', { delivered: { a: { revision: 'r1', form: 'full' } } }, dir);
    await saveSessionInjections('s', { delivered: { a: { form: 'summary' } } }, dir);
    expect((await loadSessionInjections('s', dir)).delivered.a).toEqual({ revision: 'r1', form: 'full' });
  });

  it('lets the last writer win on equal form', async () => {
    const dir = await makeDir();
    await saveSessionInjections('s', { delivered: { a: { revision: 'r1', form: 'full' } } }, dir);
    await saveSessionInjections('s', { delivered: { a: { revision: 'r2', form: 'full' } } }, dir);
    expect((await loadSessionInjections('s', dir)).delivered.a).toEqual({ revision: 'r2', form: 'full' });
  });

  it('prefers a known entry over an empty legacy one, in both directions', async () => {
    const dir = await makeDir();
    await writeFile(join(dir, 's.json'), JSON.stringify({ memoryIds: ['a', 'b'] }), 'utf-8');
    await saveSessionInjections('s', { delivered: { a: { revision: 'r1', form: 'summary' }, c: {} } }, dir);
    await saveSessionInjections('s', { delivered: { a: {} } }, dir);
    const state = await loadSessionInjections('s', dir);
    expect(state.delivered).toEqual({ a: { revision: 'r1', form: 'summary' }, b: {}, c: {} });
  });

  it('keeps the existing card hash unless a new one is given', async () => {
    const dir = await makeDir();
    await saveSessionInjections('s', { delivered: {}, cardHash: 'h1' }, dir);
    await saveSessionInjections('s', { delivered: { a: {} } }, dir);
    expect((await loadSessionInjections('s', dir)).cardHash).toBe('h1');
    await saveSessionInjections('s', { delivered: {}, cardHash: 'h2' }, dir);
    expect((await loadSessionInjections('s', dir)).cardHash).toBe('h2');
  });

  it('loses no ids across concurrent saves', async () => {
    const dir = await makeDir();
    const ids = Array.from({ length: 30 }, (_, i) => `m${i}`);
    await Promise.all(ids.map((id) => saveSessionInjections('s', { delivered: { [id]: { revision: id, form: 'full' } } }, dir)));
    const state = await loadSessionInjections('s', dir);
    expect(Object.keys(state.delivered).sort()).toEqual([...ids].sort());
    expect((await readdir(dir)).sort()).toEqual(['s.json']);
  });
});

describe('locking', () => {
  it('recovers a stale lock left by a crashed process', async () => {
    const dir = await makeDir();
    const lock = join(dir, 's.json.lock');
    await writeFile(lock, '', 'utf-8');
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    await saveSessionInjections('s', { delivered: { a: {} } }, dir);
    expect((await loadSessionInjections('s', dir)).memoryIds).toEqual(['a']);
    expect(await readdir(dir)).toEqual(['s.json']);
  });

  it('lets only one of many writers break the same stale lock', async () => {
    const dir = await makeDir();
    const lock = join(dir, 's.json.lock');
    await writeFile(lock, '', 'utf-8');
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const ids = Array.from({ length: 20 }, (_, i) => `m${i}`);
    await Promise.all(ids.map((id) => saveSessionInjections('s', { delivered: { [id]: { revision: id, form: 'full' } } }, dir)));
    expect(Object.keys((await loadSessionInjections('s', dir)).delivered).sort()).toEqual([...ids].sort());
    expect(await readdir(dir)).toEqual(['s.json']);
  });

  it('releases the lock when the write fails', async () => {
    const dir = await makeDir();
    // A directory where the state file should go makes the rename fail.
    await mkdir(join(dir, 's.json'));
    await expect(saveSessionInjections('s', { delivered: { a: {} } }, dir)).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(['s.json']);
  });
});
