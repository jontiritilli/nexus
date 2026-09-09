import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  EXTRACT_LOCK_STALE_MS,
  acquireTranscriptLease,
  beginExtractionAttempt,
  claimLegacyCursor,
  getExtractionStateHealth,
  getTranscriptExtractState,
  loadExtractState,
  recordExtractionFailure,
  recordPendingExtractionPlan,
  recordExtractionSuccess,
  transcriptKey,
  type ExtractPaths,
} from './extract-state.js';

describe('versioned extraction state', () => {
  let tempDir: string;
  let paths: ExtractPaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'nexus-extract-state-test-'));
    paths = {
      statePath: join(tempDir, 'extract-state.json'),
      logPath: join(tempDir, 'extract.log'),
      metricsPath: join(tempDir, 'extract-metrics.jsonl'),
      locksDir: join(tempDir, 'extract-locks'),
    };
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('keys state by canonical transcript path without exposing the path', () => {
    const first = transcriptKey(join(tempDir, 'one.jsonl'));
    expect(first).toBe(transcriptKey(join(tempDir, '.', 'one.jsonl')));
    expect(first).not.toBe(transcriptKey(join(tempDir, 'two.jsonl')));
    expect(first).toMatch(/^[a-f0-9]{32}$/);
    expect(first).not.toContain(tempDir);
  });

  it('loads missing state as schema v2', async () => {
    await expect(loadExtractState(paths)).resolves.toEqual({
      schema_version: 2,
      transcripts: {},
    });
  });

  it('fails closed when state is corrupt instead of treating it as empty', async () => {
    await writeFile(paths.statePath, '{not-json', 'utf-8');
    await expect(loadExtractState(paths)).rejects.toThrow('Could not load extraction state');
  });

  it('claims a matching legacy cursor for only one transcript', async () => {
    await writeFile(paths.statePath, JSON.stringify({ lastUuid: 'legacy-2' }), 'utf-8');
    const key = transcriptKey(join(tempDir, 'matching.jsonl'));
    const otherKey = transcriptKey(join(tempDir, 'other.jsonl'));
    const now = new Date('2026-09-08T12:00:00.000Z');

    const before = await getTranscriptExtractState(key, paths);
    expect(before.legacyLastUuid).toBe('legacy-2');
    await expect(claimLegacyCursor(key, 'session-a', true, paths, now)).resolves.toBe('legacy-2');
    await expect(claimLegacyCursor(otherKey, 'session-b', true, paths, now)).resolves.toBeUndefined();

    const state = await loadExtractState(paths);
    expect(state.transcripts[key].last_uuid).toBe('legacy-2');
    expect(state.legacy).toMatchObject({
      last_uuid: 'legacy-2',
      claimed_by: key,
      migrated_at: now.toISOString(),
    });
  });

  it('does not claim a legacy cursor absent from the current transcript', async () => {
    await writeFile(paths.statePath, JSON.stringify({ lastUuid: 'somewhere-else' }), 'utf-8');
    const key = transcriptKey(join(tempDir, 'new.jsonl'));
    await expect(claimLegacyCursor(key, 'session', false, paths)).resolves.toBeUndefined();
    const state = await loadExtractState(paths);
    expect(state.transcripts).toEqual({});
    expect(state.legacy?.claimed_by).toBeUndefined();
  });

  it('preserves unknown root and transcript fields during atomic updates', async () => {
    const key = transcriptKey(join(tempDir, 'future.jsonl'));
    await writeFile(paths.statePath, JSON.stringify({
      schema_version: 2,
      future_root: { enabled: true },
      transcripts: {
        [key]: {
          transcript_key: key,
          consecutive_failures: 0,
          future_field: 'keep-me',
        },
      },
    }), 'utf-8');

    await recordExtractionSuccess(key, 'session', 'uuid-1', paths, new Date('2026-09-08T12:00:00Z'));
    const state = JSON.parse(await readFile(paths.statePath, 'utf-8'));
    expect(state.future_root).toEqual({ enabled: true });
    expect(state.transcripts[key].future_field).toBe('keep-me');
    expect(state.transcripts[key].last_uuid).toBe('uuid-1');
  });

  it('debounces repeated attempts and applies durable exponential backoff', async () => {
    const key = transcriptKey(join(tempDir, 'retry.jsonl'));
    const firstAt = new Date('2026-09-08T12:00:00Z');
    await expect(beginExtractionAttempt(key, 'session', paths, firstAt)).resolves.toMatchObject({ allowed: true });
    await expect(beginExtractionAttempt(key, 'session', paths, new Date(firstAt.getTime() + 1_000))).resolves.toMatchObject({
      allowed: false,
      reason: 'debounce',
    });

    await recordExtractionFailure(
      key,
      'session',
      { kind: 'network', message: 'offline' },
      paths,
      firstAt,
      () => 0.5,
    );
    const failed = (await getTranscriptExtractState(key, paths)).state!;
    expect(failed.consecutive_failures).toBe(1);
    expect(failed.next_retry_at).toBe('2026-09-08T12:00:30.000Z');
    await expect(beginExtractionAttempt(key, 'session', paths, new Date(firstAt.getTime() + 10_000))).resolves.toMatchObject({
      allowed: false,
      reason: 'backoff',
    });

    await recordExtractionFailure(
      key,
      'session',
      { kind: 'network', message: 'still offline' },
      paths,
      new Date(firstAt.getTime() + 30_000),
      () => 0.5,
    );
    const failedAgain = (await getTranscriptExtractState(key, paths)).state!;
    expect(failedAgain.consecutive_failures).toBe(2);
    expect(failedAgain.next_retry_at).toBe('2026-09-08T12:01:30.000Z');
  });

  it('retains the cursor on failure and advances it only on success', async () => {
    const key = transcriptKey(join(tempDir, 'cursor.jsonl'));
    const now = new Date('2026-09-08T12:00:00Z');
    await recordExtractionSuccess(key, 'session', 'uuid-1', paths, now);
    await recordExtractionFailure(
      key,
      'session',
      { kind: 'memory-write', message: 'disk full' },
      paths,
      new Date(now.getTime() + 20_000),
      () => 0.5,
    );
    expect((await getTranscriptExtractState(key, paths)).state).toMatchObject({
      last_uuid: 'uuid-1',
      consecutive_failures: 1,
      last_error: { kind: 'memory-write' },
    });

    await recordExtractionSuccess(key, 'session', 'uuid-2', paths, new Date(now.getTime() + 90_000));
    expect((await getTranscriptExtractState(key, paths)).state).toMatchObject({
      last_uuid: 'uuid-2',
      consecutive_failures: 0,
      last_success_at: '2026-09-08T12:01:30.000Z',
    });
    expect((await getTranscriptExtractState(key, paths)).state?.last_error).toBeUndefined();
  });

  it('persists a validated pending plan across failures and clears it on success', async () => {
    const key = transcriptKey(join(tempDir, 'pending.jsonl'));
    const now = new Date('2026-09-08T12:00:00Z');
    await recordPendingExtractionPlan(key, 'session', {
      cursor: 'uuid-2',
      candidate_ids: ['one', 'one', 'two'],
      result: { actions: [{ action: 'ignore', reason: 'test' }], episode: null },
    }, paths, now);
    await recordExtractionFailure(
      key,
      'session',
      { kind: 'memory-write', message: 'retry' },
      paths,
      now,
      () => 0.5,
    );
    expect((await getTranscriptExtractState(key, paths)).state?.pending_plan).toMatchObject({
      cursor: 'uuid-2',
      candidate_ids: ['one', 'two'],
    });

    await recordExtractionSuccess(
      key,
      'session',
      'uuid-2',
      paths,
      new Date(now.getTime() + 60_000),
    );
    expect((await getTranscriptExtractState(key, paths)).state?.pending_plan).toBeUndefined();
  });

  it('allows separate transcript locks but not overlapping work for one transcript', async () => {
    const first = await acquireTranscriptLease('first', paths);
    expect(first).not.toBeNull();
    await expect(acquireTranscriptLease('first', paths)).resolves.toBeNull();
    const second = await acquireTranscriptLease('second', paths);
    expect(second).not.toBeNull();

    await first!.release();
    const reacquired = await acquireTranscriptLease('first', paths);
    expect(reacquired).not.toBeNull();
    await reacquired!.release();
    await second!.release();
  });

  it('recovers a stale transcript lock', async () => {
    const lockPath = join(paths.locksDir, 'stale.lock');
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({ token: 'abandoned' }), 'utf-8');
    const staleAt = new Date(Date.now() - EXTRACT_LOCK_STALE_MS - 1_000);
    await utimes(lockPath, staleAt, staleAt);

    const recovered = await acquireTranscriptLease('stale', paths);
    expect(recovered).not.toBeNull();
    expect(recovered?.token).not.toBe('abandoned');
    await recovered!.release();
  });

  it('summarizes backlog, retry, errors, and locks for status', async () => {
    const key = transcriptKey(join(tempDir, 'health.jsonl'));
    const now = new Date('2026-09-08T12:00:00Z');
    await recordExtractionFailure(
      key,
      'session',
      { kind: 'rate-limit', status: 429, message: 'retry later' },
      paths,
      now,
      () => 0.5,
    );
    const lease = await acquireTranscriptLease(key, paths);

    const health = await getExtractionStateHealth(paths, new Date(now.getTime() + 1_000));
    expect(health).toMatchObject({
      stateVersion: 2,
      transcriptCount: 1,
      latestAttemptAt: now.toISOString(),
      backlogCount: 1,
      retryCount: 1,
      activeLocks: 1,
      staleLocks: 0,
      lastError: { kind: 'rate-limit', status: 429 },
    });
    await lease!.release();
  });
});
