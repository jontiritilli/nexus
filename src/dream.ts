import { appendFile, mkdir, open, readFile, stat, unlink } from 'fs/promises';
import { dirname, join } from 'path';
import { runAudit, type AuditRunOptions } from './audit-run.js';
import { readAuditPlan, stableJson, type AuditAction, type AuditMemoryState } from './audit-plan.js';
import { readMetrics } from './metrics.js';
import { readEvents } from './provenance.js';
import { loadConfig } from './vault.js';

/**
 * The dream pass is background curation: when the user has been idle and
 * enough memories changed since the last run, it repeats the audit's
 * low-risk, review-free repairs (each with snapshot and rollback) and leaves
 * everything that needs judgment in a review plan. Every run is logged with
 * per-memory Added / Updated / Removed changes and before/after values.
 */
export interface DreamConfig {
  enabled: boolean;
  /** Distinct memories changed since the last run before a run is due. */
  threshold: number;
  cooldownHours: number;
  /** Minimum time since the last injected prompt, so runs never race a session. */
  idleMinutes: number;
}

export const DEFAULT_DREAM_CONFIG: DreamConfig = {
  enabled: true,
  threshold: 20,
  cooldownHours: 8,
  idleMinutes: 60,
};

const CHANGE_EVENTS = new Set(['created', 'edited', 'feedback', 'merged', 'derived', 'moved', 'superseded', 'deleted']);
const LOCK_STALE_MS = 60 * 60 * 1000;

export interface DreamChange {
  memory_id: string;
  change: 'Added' | 'Updated' | 'Removed';
  action_type: string;
  fields: Array<{ field: string; before: unknown; after: unknown }>;
}

export interface DreamRun {
  id: string;
  trigger: 'manual' | 'schedule';
  started_at: string;
  completed_at: string;
  status: 'completed' | 'failed';
  applied: number;
  changes: DreamChange[];
  pending: Record<string, number>;
  pending_total: number;
  review_plan?: string;
  reports: string[];
  error?: string;
}

export interface DreamGate {
  due: boolean;
  reasons: string[];
  changedSinceLastRun: number;
  lastRun?: DreamRun;
}

export function dreamLogPath(vaultPath: string): string {
  return join(vaultPath, '_provenance', 'dream-runs.jsonl');
}

export async function resolveDreamConfig(): Promise<DreamConfig> {
  const config = (await loadConfig()) as { dream?: Partial<DreamConfig> };
  const merged = { ...DEFAULT_DREAM_CONFIG, ...(config.dream ?? {}) };
  const env = process.env.NEXUS_DREAM?.trim().toLowerCase();
  if (env === 'off' || env === '0' || env === 'false') merged.enabled = false;
  return merged;
}

export async function readDreamRuns(vaultPath: string): Promise<DreamRun[]> {
  try {
    const raw = await readFile(dreamLogPath(vaultPath), 'utf-8');
    return raw.split('\n').filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line) as DreamRun];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** Decide whether a scheduled run is due. Reads only; never mutates. */
export async function checkDreamGate(
  vaultPath: string,
  config: DreamConfig,
  nowMs = Date.now(),
  deps: { readMetrics?: typeof readMetrics } = {},
): Promise<DreamGate> {
  const reasons: string[] = [];
  const lastRun = (await readDreamRuns(vaultPath)).at(-1);
  const sinceMs = lastRun ? Date.parse(lastRun.started_at) : 0;
  const changed = new Set(
    (await readEvents(vaultPath))
      .filter((event) => CHANGE_EVENTS.has(event.event) && Date.parse(event.ts) > sinceMs)
      .map((event) => event.memory_id),
  ).size;

  if (!config.enabled) reasons.push('disabled');
  if (changed < config.threshold) reasons.push(`${changed}/${config.threshold} memories changed since the last run`);
  if (lastRun) {
    const readyAt = Date.parse(lastRun.completed_at) + config.cooldownHours * 3600_000;
    if (nowMs < readyAt) reasons.push(`cooldown until ${new Date(readyAt).toISOString()}`);
  }
  const lastInjection = (await (deps.readMetrics ?? readMetrics)()).reduce(
    (latest, record) => Math.max(latest, Date.parse(record.ts) || 0),
    0,
  );
  if (lastInjection && nowMs - lastInjection < config.idleMinutes * 60_000) {
    reasons.push(`active within the last ${config.idleMinutes} minutes`);
  }
  return { due: reasons.length === 0, reasons, changedSinceLastRun: changed, ...(lastRun ? { lastRun } : {}) };
}

async function acquireDreamLock(vaultPath: string, nowMs: number): Promise<(() => Promise<void>) | null> {
  const path = join(vaultPath, '_migrations', 'dream.lock');
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date(nowMs).toISOString() }));
      await handle.close();
      return async () => { await unlink(path).catch(() => {}); };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = await stat(path).catch(() => null);
      // A crashed run must not block dreaming forever.
      if (attempt === 0 && info && nowMs - info.mtimeMs > LOCK_STALE_MS) {
        await unlink(path).catch(() => {});
        continue;
      }
      return null;
    }
  }
  return null;
}

function describeState(state: AuditMemoryState | null | undefined): Record<string, unknown> {
  if (!state) return {};
  const { content_sha256, content_length, ...rest } = state;
  return { ...rest, content: `${content_length} chars (${content_sha256.slice(0, 12)})` };
}

/** Field-level before/after for one memory touched by an applied action. */
export function describeChange(action: AuditAction, memoryId: string): DreamChange {
  const before = action.before[memoryId];
  const after = action.after[memoryId];
  const change: DreamChange['change'] = !before ? 'Added' : after === null || action.mutation.kind === 'delete' ? 'Removed' : 'Updated';
  const left = describeState(before);
  const right = describeState(after);
  const fields = [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((field) => stableJson(left[field]) !== stableJson(right[field]))
    .sort()
    .map((field) => ({ field, before: left[field] ?? null, after: right[field] ?? null }));
  return { memory_id: memoryId, change, action_type: action.action_type, fields };
}

export interface RunDreamOptions {
  trigger?: DreamRun['trigger'];
  nowMs?: number;
  audit?: Pick<AuditRunOptions, 'analyze' | 'applyOptions' | 'maxPasses'>;
}

/**
 * Run one dream pass. Returns null when another run holds the lock. Failures
 * are recorded in the run log rather than thrown, so a background run is
 * always observable.
 */
export async function runDream(vaultPath: string, opts: RunDreamOptions = {}): Promise<DreamRun | null> {
  const nowMs = opts.nowMs ?? Date.now();
  const release = await acquireDreamLock(vaultPath, nowMs);
  if (!release) return null;
  const startedAt = new Date(nowMs).toISOString();
  const run: DreamRun = {
    id: `dream-${startedAt.replace(/[:.]/g, '-')}`,
    trigger: opts.trigger ?? 'manual',
    started_at: startedAt,
    completed_at: startedAt,
    status: 'completed',
    applied: 0,
    changes: [],
    pending: {},
    pending_total: 0,
    reports: [],
  };
  try {
    const report = await runAudit(vaultPath, {
      apply: true,
      runDir: join(vaultPath, '_migrations', 'runs', run.id),
      ...opts.audit,
    });
    for (const pass of report.passes) {
      if (!pass.report_path) continue;
      run.reports.push(pass.report_path);
      const plan = await readAuditPlan(pass.plan_path);
      for (const action of plan.actions.filter((item) => item.decision === 'approved')) {
        run.applied++;
        for (const id of action.memory_ids) run.changes.push(describeChange(action, id));
      }
    }
    run.pending = report.pending as Record<string, number>;
    run.pending_total = report.pending_total;
    if (report.pending_total && report.final_plan_path) run.review_plan = report.final_plan_path;
  } catch (error) {
    run.status = 'failed';
    run.error = error instanceof Error ? error.message : String(error);
  } finally {
    run.completed_at = new Date().toISOString();
    await mkdir(dirname(dreamLogPath(vaultPath)), { recursive: true });
    await appendFile(dreamLogPath(vaultPath), JSON.stringify(run) + '\n', 'utf-8');
    await release();
  }
  return run;
}
