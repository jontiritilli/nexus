import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'fs/promises';
import { createHash, randomUUID } from 'crypto';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';

export const EXTRACT_STATE_SCHEMA_VERSION = 2;
export const EXTRACT_DEBOUNCE_MS = 15_000;
export const EXTRACT_LOCK_STALE_MS = 15 * 60_000;

const STATE_LOCK_STALE_MS = 30_000;
const STATE_LOCK_WAIT_MS = 5_000;
const MAX_BACKOFF_MS = 60 * 60_000;

export type ExtractionFailureKind =
  | 'no-credentials'
  | 'auth'
  | 'rate-limit'
  | 'api'
  | 'network'
  | 'empty-response'
  | 'parse'
  | 'transcript-io'
  | 'vault-io'
  | 'memory-write'
  | 'episode-write'
  | 'state-io';

export interface ExtractionFailure {
  kind: ExtractionFailureKind;
  at: string;
  message: string;
  status?: number;
}

export interface TranscriptExtractState {
  transcript_key: string;
  session_id?: string;
  last_uuid?: string;
  last_attempt_at?: string;
  last_success_at?: string;
  last_error?: ExtractionFailure;
  consecutive_failures: number;
  next_retry_at?: string;
  debounce_until?: string;
  pending_plan?: PendingExtractionPlan;
  [key: string]: unknown;
}

export interface PendingExtractionPlan {
  cursor: string;
  candidate_ids: string[];
  /** Memories injected during the planned turns; absent on pre-E1 plans. */
  injected_ids?: string[];
  result: unknown;
  created_at: string;
}

export interface ExtractStateV2 {
  schema_version: typeof EXTRACT_STATE_SCHEMA_VERSION;
  transcripts: Record<string, TranscriptExtractState>;
  legacy?: {
    last_uuid: string;
    claimed_by?: string;
    migrated_at?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ExtractPaths {
  statePath: string;
  logPath: string;
  metricsPath: string;
  locksDir: string;
}

export interface ExtractionLease {
  readonly lockPath: string;
  readonly token: string;
  release(): Promise<void>;
}

export interface ExtractionStateHealth {
  stateVersion: number;
  transcriptCount: number;
  latestAttemptAt?: string;
  latestSuccessAt?: string;
  backlogCount: number;
  retryCount: number;
  lastError?: ExtractionFailure;
  stateError?: string;
  activeLocks: number;
  staleLocks: number;
}

const DEFAULT_ROOT = join(homedir(), '.nexus');

export function resolveExtractPaths(overrides: Partial<ExtractPaths> = {}): ExtractPaths {
  return {
    statePath: overrides.statePath ?? join(DEFAULT_ROOT, 'extract-state.json'),
    logPath: overrides.logPath ?? join(DEFAULT_ROOT, 'extract.log'),
    metricsPath: overrides.metricsPath ?? join(DEFAULT_ROOT, 'extract-metrics.jsonl'),
    locksDir: overrides.locksDir ?? join(DEFAULT_ROOT, 'extract-locks'),
  };
}

/** A stable, privacy-preserving identifier for one transcript file. */
export function transcriptKey(transcriptPath: string): string {
  return createHash('sha256').update(resolve(transcriptPath)).digest('hex').slice(0, 32);
}

function emptyState(): ExtractStateV2 {
  return { schema_version: EXTRACT_STATE_SCHEMA_VERSION, transcripts: {} };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function normalizeTranscriptState(
  key: string,
  value: unknown,
): TranscriptExtractState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Extraction state for transcript ${key} is invalid.`);
  }
  const raw = value as Record<string, unknown>;
  let pendingPlan: PendingExtractionPlan | undefined;
  if (raw.pending_plan !== undefined) {
    const pending = raw.pending_plan;
    if (!pending || typeof pending !== 'object' || Array.isArray(pending)) {
      throw new Error(`Pending extraction plan for transcript ${key} is invalid.`);
    }
    const plan = pending as Record<string, unknown>;
    if (
      typeof plan.cursor !== 'string' ||
      !Array.isArray(plan.candidate_ids) ||
      plan.candidate_ids.some((id) => typeof id !== 'string') ||
      (plan.injected_ids !== undefined && (
        !Array.isArray(plan.injected_ids) || plan.injected_ids.some((id) => typeof id !== 'string')
      )) ||
      typeof plan.created_at !== 'string' ||
      !Number.isFinite(Date.parse(plan.created_at)) ||
      plan.result === undefined
    ) {
      throw new Error(`Pending extraction plan for transcript ${key} is invalid.`);
    }
    pendingPlan = {
      cursor: plan.cursor,
      candidate_ids: [...new Set(plan.candidate_ids as string[])],
      ...(plan.injected_ids ? { injected_ids: [...new Set(plan.injected_ids as string[])] } : {}),
      result: plan.result,
      created_at: plan.created_at,
    };
  }
  return {
    ...raw,
    transcript_key: typeof raw.transcript_key === 'string' ? raw.transcript_key : key,
    consecutive_failures:
      typeof raw.consecutive_failures === 'number' && raw.consecutive_failures >= 0
        ? Math.floor(raw.consecutive_failures)
        : 0,
    ...(pendingPlan ? { pending_plan: pendingPlan } : {}),
  };
}

function normalizeState(parsed: unknown): ExtractStateV2 {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Extraction state root must be a JSON object.');
  }

  const raw = parsed as Record<string, unknown>;
  if (raw.schema_version === undefined && typeof raw.lastUuid === 'string') {
    return {
      schema_version: EXTRACT_STATE_SCHEMA_VERSION,
      transcripts: {},
      legacy: { last_uuid: raw.lastUuid },
    };
  }

  if (raw.schema_version !== EXTRACT_STATE_SCHEMA_VERSION) {
    throw new Error(`Unsupported extraction state version: ${String(raw.schema_version)}.`);
  }
  if (!raw.transcripts || typeof raw.transcripts !== 'object' || Array.isArray(raw.transcripts)) {
    throw new Error('Extraction state has no valid transcripts map.');
  }

  const transcripts = Object.fromEntries(
    Object.entries(raw.transcripts as Record<string, unknown>).map(([key, value]) => [
      key,
      normalizeTranscriptState(key, value),
    ]),
  );

  return {
    ...raw,
    schema_version: EXTRACT_STATE_SCHEMA_VERSION,
    transcripts,
  } as ExtractStateV2;
}

export async function loadExtractState(paths: Partial<ExtractPaths> = {}): Promise<ExtractStateV2> {
  const { statePath } = resolveExtractPaths(paths);
  let raw: string;
  try {
    raw = await readFile(statePath, 'utf-8');
  } catch (error) {
    if (isMissing(error)) return emptyState();
    throw new Error(`Could not read extraction state (${(error as NodeJS.ErrnoException).code ?? 'I/O error'}).`);
  }

  try {
    return normalizeState(JSON.parse(raw));
  } catch (error) {
    throw new Error(`Could not load extraction state: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function writeStateAtomic(statePath: string, state: ExtractStateV2): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  const tempPath = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
    await rename(tempPath, statePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

async function lockIsStale(lockPath: string, nowMs: number, staleMs: number): Promise<boolean> {
  try {
    const lockStat = await stat(lockPath);
    return nowMs - lockStat.mtimeMs > staleMs;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function acquireLease(
  lockPath: string,
  options: {
    waitMs: number;
    staleMs: number;
    heartbeatMs?: number;
    now?: () => Date;
  },
): Promise<ExtractionLease | null> {
  const token = randomUUID();
  const now = options.now ?? (() => new Date());
  const deadline = now().getTime() + options.waitMs;
  await mkdir(dirname(lockPath), { recursive: true });

  while (true) {
    try {
      await mkdir(lockPath);
      try {
        await writeFile(
          join(lockPath, 'owner.json'),
          JSON.stringify({ token, pid: process.pid, started_at: now().toISOString() }),
          { encoding: 'utf-8', mode: 0o600 },
        );
      } catch (error) {
        await rm(lockPath, { recursive: true, force: true });
        throw error;
      }

      let heartbeat: NodeJS.Timeout | undefined;
      if (options.heartbeatMs) {
        heartbeat = setInterval(() => {
          const current = new Date();
          void utimes(lockPath, current, current).catch(() => {});
        }, options.heartbeatMs);
        heartbeat.unref();
      }

      return {
        lockPath,
        token,
        async release() {
          if (heartbeat) clearInterval(heartbeat);
          try {
            const owner = JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf-8')) as { token?: string };
            if (owner.token === token) await rm(lockPath, { recursive: true, force: true });
          } catch (error) {
            if (!isMissing(error)) throw error;
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

      const currentMs = now().getTime();
      if (await lockIsStale(lockPath, currentMs, options.staleMs)) {
        const stalePath = `${lockPath}.stale-${token}`;
        try {
          await rename(lockPath, stalePath);
          await rm(stalePath, { recursive: true, force: true });
          continue;
        } catch (renameError) {
          if (!['ENOENT', 'EEXIST'].includes((renameError as NodeJS.ErrnoException).code ?? '')) {
            throw renameError;
          }
        }
      }

      if (currentMs >= deadline) return null;
      await wait(Math.min(50, Math.max(1, deadline - currentMs)));
    }
  }
}

export async function acquireTranscriptLease(
  key: string,
  paths: Partial<ExtractPaths> = {},
  now: () => Date = () => new Date(),
): Promise<ExtractionLease | null> {
  const { locksDir } = resolveExtractPaths(paths);
  return acquireLease(join(locksDir, `${key}.lock`), {
    waitMs: 0,
    staleMs: EXTRACT_LOCK_STALE_MS,
    heartbeatMs: 30_000,
    now,
  });
}

async function mutateState<T>(
  paths: Partial<ExtractPaths>,
  mutate: (state: ExtractStateV2) => T,
): Promise<T> {
  const resolvedPaths = resolveExtractPaths(paths);
  const lease = await acquireLease(`${resolvedPaths.statePath}.lock`, {
    waitMs: STATE_LOCK_WAIT_MS,
    staleMs: STATE_LOCK_STALE_MS,
    heartbeatMs: 5_000,
  });
  if (!lease) throw new Error('Timed out waiting for the extraction state lock.');

  try {
    const state = await loadExtractState(resolvedPaths);
    const result = mutate(state);
    await writeStateAtomic(resolvedPaths.statePath, state);
    return result;
  } finally {
    await lease.release();
  }
}

export async function getTranscriptExtractState(
  key: string,
  paths: Partial<ExtractPaths> = {},
): Promise<{ state?: TranscriptExtractState; legacyLastUuid?: string }> {
  const state = await loadExtractState(paths);
  return {
    state: state.transcripts[key],
    legacyLastUuid:
      !state.transcripts[key] && !state.legacy?.claimed_by
        ? state.legacy?.last_uuid
        : undefined,
  };
}

export async function claimLegacyCursor(
  key: string,
  sessionId: string | undefined,
  cursorExistsInTranscript: boolean,
  paths: Partial<ExtractPaths> = {},
  now: Date = new Date(),
): Promise<string | undefined> {
  if (!cursorExistsInTranscript) return undefined;
  return mutateState(paths, (state) => {
    const existing = state.transcripts[key];
    if (existing) return existing.last_uuid;
    if (!state.legacy || state.legacy.claimed_by) return undefined;

    state.transcripts[key] = {
      transcript_key: key,
      session_id: sessionId,
      last_uuid: state.legacy.last_uuid,
      consecutive_failures: 0,
    };
    state.legacy = {
      ...state.legacy,
      claimed_by: key,
      migrated_at: now.toISOString(),
    };
    return state.legacy.last_uuid;
  });
}

function futureTimestamp(value: unknown, nowMs: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > nowMs ? value : undefined;
}

export type BeginAttemptResult =
  | { allowed: true; lastUuid?: string }
  | { allowed: false; reason: 'backoff' | 'debounce'; retryAt: string };

export function extractionGate(
  entry: TranscriptExtractState | undefined,
  now: Date = new Date(),
): Exclude<BeginAttemptResult, { allowed: true }> | null {
  if (!entry) return null;
  const backoffUntil = futureTimestamp(entry.next_retry_at, now.getTime());
  if (backoffUntil) return { allowed: false, reason: 'backoff', retryAt: backoffUntil };
  const debounceUntil = futureTimestamp(entry.debounce_until, now.getTime());
  if (debounceUntil) return { allowed: false, reason: 'debounce', retryAt: debounceUntil };
  return null;
}

export async function beginExtractionAttempt(
  key: string,
  sessionId: string | undefined,
  paths: Partial<ExtractPaths> = {},
  now: Date = new Date(),
): Promise<BeginAttemptResult> {
  return mutateState(paths, (state) => {
    const existing = state.transcripts[key];
    const entry: TranscriptExtractState = existing ?? {
      transcript_key: key,
      consecutive_failures: 0,
    };
    const nowMs = now.getTime();
    const gate = extractionGate(entry, now);
    if (gate) return gate;

    entry.session_id = sessionId ?? entry.session_id;
    entry.last_attempt_at = now.toISOString();
    entry.debounce_until = new Date(nowMs + EXTRACT_DEBOUNCE_MS).toISOString();
    state.transcripts[key] = entry;
    return { allowed: true, lastUuid: entry.last_uuid };
  });
}

const BACKOFF_BASE_MS: Record<ExtractionFailureKind, number> = {
  'no-credentials': 15 * 60_000,
  auth: 15 * 60_000,
  'rate-limit': 60_000,
  api: 60_000,
  network: 30_000,
  'empty-response': 60_000,
  parse: 60_000,
  'transcript-io': 60_000,
  'vault-io': 60_000,
  'memory-write': 60_000,
  'episode-write': 60_000,
  'state-io': 60_000,
};

export function calculateExtractionBackoffMs(
  kind: ExtractionFailureKind,
  consecutiveFailures: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const unjittered = Math.min(MAX_BACKOFF_MS, BACKOFF_BASE_MS[kind] * (2 ** exponent));
  const jitter = 0.8 + Math.min(1, Math.max(0, random())) * 0.4;
  return Math.min(MAX_BACKOFF_MS, Math.round(unjittered * jitter));
}

export async function recordExtractionFailure(
  key: string,
  sessionId: string | undefined,
  failure: Omit<ExtractionFailure, 'at'>,
  paths: Partial<ExtractPaths> = {},
  now: Date = new Date(),
  random: () => number = Math.random,
): Promise<TranscriptExtractState> {
  return mutateState(paths, (state) => {
    const entry = state.transcripts[key] ?? {
      transcript_key: key,
      consecutive_failures: 0,
    };
    const consecutiveFailures = entry.consecutive_failures + 1;
    const backoffMs = calculateExtractionBackoffMs(failure.kind, consecutiveFailures, random);
    entry.session_id = sessionId ?? entry.session_id;
    entry.last_attempt_at = now.toISOString();
    entry.consecutive_failures = consecutiveFailures;
    entry.last_error = { ...failure, at: now.toISOString() };
    entry.next_retry_at = new Date(now.getTime() + backoffMs).toISOString();
    entry.debounce_until = undefined;
    state.transcripts[key] = entry;
    return entry;
  });
}

/** Persist a fully validated plan before its first mutation so retries resume it. */
export async function recordPendingExtractionPlan(
  key: string,
  sessionId: string | undefined,
  pendingPlan: Omit<PendingExtractionPlan, 'created_at'>,
  paths: Partial<ExtractPaths> = {},
  now: Date = new Date(),
): Promise<TranscriptExtractState> {
  return mutateState(paths, (state) => {
    const entry = state.transcripts[key] ?? {
      transcript_key: key,
      consecutive_failures: 0,
    };
    entry.session_id = sessionId ?? entry.session_id;
    entry.pending_plan = {
      ...pendingPlan,
      candidate_ids: [...new Set(pendingPlan.candidate_ids)],
      created_at: now.toISOString(),
    };
    state.transcripts[key] = entry;
    return entry;
  });
}

export async function recordExtractionSuccess(
  key: string,
  sessionId: string | undefined,
  lastUuid: string | undefined,
  paths: Partial<ExtractPaths> = {},
  now: Date = new Date(),
): Promise<TranscriptExtractState> {
  return mutateState(paths, (state) => {
    const entry = state.transcripts[key] ?? {
      transcript_key: key,
      consecutive_failures: 0,
    };
    entry.session_id = sessionId ?? entry.session_id;
    if (lastUuid) entry.last_uuid = lastUuid;
    entry.last_success_at = now.toISOString();
    entry.consecutive_failures = 0;
    entry.last_error = undefined;
    entry.next_retry_at = undefined;
    entry.debounce_until = new Date(now.getTime() + EXTRACT_DEBOUNCE_MS).toISOString();
    entry.pending_plan = undefined;
    state.transcripts[key] = entry;
    return entry;
  });
}

function latestTimestamp(values: Array<string | undefined>): string | undefined {
  return values
    .filter((value): value is string => typeof value === 'string')
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

async function readLockHealth(
  locksDir: string,
  now: Date,
): Promise<{ activeLocks: number; staleLocks: number }> {
  let entries: string[];
  try {
    entries = await readdir(locksDir);
  } catch (error) {
    if (isMissing(error)) return { activeLocks: 0, staleLocks: 0 };
    throw error;
  }

  let activeLocks = 0;
  let staleLocks = 0;
  for (const entry of entries.filter((name) => name.endsWith('.lock'))) {
    try {
      if (await lockIsStale(join(locksDir, entry), now.getTime(), EXTRACT_LOCK_STALE_MS)) {
        staleLocks++;
      } else {
        activeLocks++;
      }
    } catch {
      // A lock can disappear while status is reading it; the next status run
      // will report the settled state.
    }
  }
  return { activeLocks, staleLocks };
}

export async function getExtractionStateHealth(
  paths: Partial<ExtractPaths> = {},
  now: Date = new Date(),
): Promise<ExtractionStateHealth> {
  const resolvedPaths = resolveExtractPaths(paths);
  const locks = await readLockHealth(resolvedPaths.locksDir, now).catch(() => ({
    activeLocks: 0,
    staleLocks: 0,
  }));

  try {
    const state = await loadExtractState(resolvedPaths);
    const transcripts = Object.values(state.transcripts);
    const errors = transcripts
      .map((entry) => entry.last_error)
      .filter((failure): failure is ExtractionFailure => Boolean(failure))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return {
      stateVersion: state.schema_version,
      transcriptCount: transcripts.length,
      latestAttemptAt: latestTimestamp(transcripts.map((entry) => entry.last_attempt_at)),
      latestSuccessAt: latestTimestamp(transcripts.map((entry) => entry.last_success_at)),
      backlogCount: transcripts.filter((entry) => entry.consecutive_failures > 0).length,
      retryCount: transcripts.filter((entry) => Boolean(futureTimestamp(entry.next_retry_at, now.getTime()))).length,
      lastError: errors[0],
      ...locks,
    };
  } catch (error) {
    return {
      stateVersion: EXTRACT_STATE_SCHEMA_VERSION,
      transcriptCount: 0,
      backlogCount: 0,
      retryCount: 0,
      stateError: error instanceof Error ? error.message : String(error),
      ...locks,
    };
  }
}
