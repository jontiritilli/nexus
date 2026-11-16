import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSessionInjections, recordInjection } from './metrics.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('readSessionInjections', () => {
  it('returns unique memory IDs injected into one session inside the window', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-metrics-test-'));
    roots.push(root);
    const path = join(root, 'metrics.jsonl');
    const base = { durationMs: 1, memoryCount: 1, estimatedTokens: 1 };
    await recordInjection({ ...base, ts: '2026-09-08T11:00:00.000Z', memoryIds: ['too-early'], sessionId: 's1' }, { path });
    await recordInjection({ ...base, ts: '2026-09-08T12:00:00.000Z', memoryIds: ['a', 'b'], sessionId: 's1' }, { path });
    await recordInjection({ ...base, ts: '2026-09-08T12:01:00.000Z', memoryIds: ['b', 'c'], sessionId: 's1' }, { path });
    await recordInjection({ ...base, ts: '2026-09-08T12:01:00.000Z', memoryIds: ['other'], sessionId: 's2' }, { path });
    await recordInjection({ ...base, ts: '2026-09-08T12:01:00.000Z', memoryIds: ['unattributed'] }, { path });

    await expect(readSessionInjections(
      's1',
      Date.parse('2026-09-08T11:59:00.000Z'),
      Date.parse('2026-09-08T12:02:00.000Z'),
      { path },
    )).resolves.toEqual(['a', 'b', 'c']);
  });

  it('also reports memories a session holds but did not receive again this turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-metrics-test-'));
    roots.push(root);
    const path = join(root, 'metrics.jsonl');
    const base = { durationMs: 1, memoryCount: 0, estimatedTokens: 0 };
    await recordInjection({ ...base, ts: '2026-09-08T12:00:00.000Z', memoryIds: [], carriedIds: ['sent-earlier'], repeatsSkipped: 1, sessionId: 's1' }, { path });
    await recordInjection({ ...base, ts: '2026-09-08T12:00:30.000Z', memoryIds: ['new'], carriedIds: ['sent-earlier', 'new'], sessionId: 's1' }, { path });

    const ids = await readSessionInjections('s1', Date.parse('2026-09-08T11:59:00.000Z'), Date.parse('2026-09-08T12:05:00.000Z'), { path });

    expect(ids.sort()).toEqual(['new', 'sent-earlier']);
  });
});
