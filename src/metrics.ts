import { readFile, writeFile, mkdir } from 'fs/promises';
import { join, dirname } from 'path';
import { homedir } from 'os';

const METRICS_PATH = join(homedir(), '.nexus', 'metrics.jsonl');
const MAX_RECORDS = 1000;
const SESSION_GAP_MS = 30 * 60 * 1000; // 30 min gap = new session

export interface InjectionRecord {
  ts: string;
  durationMs: number;
  memoryCount: number;
  estimatedTokens: number;
  memoryIds: string[];
  /** Host session that received the injection, so extraction can judge it later. */
  sessionId?: string;
  /** Memories withheld because every cited file, line, or symbol was gone. */
  citationBlocked?: string[];
  budgetTokens?: number;
  /** Tokens spent per retrieval source (card, keyword, semantic, other). */
  sectionTokens?: Partial<Record<'card' | 'keyword' | 'semantic' | 'other', number>>;
  cardLines?: number;
  /** Injected as their summary because the full body did not fit the budget. */
  summarized?: string[];
  /** Ranked but left out because even the summary did not fit. */
  omitted?: string[];
  embedMs?: number;
  searchMs?: number;
  semantic?: boolean;
  /** Memories this session already holds, not re-sent this turn. Extraction still judges them. */
  carriedIds?: string[];
  /** Retrieved memories left out because the session already received them. */
  repeatsSkipped?: number;
  /** Links to the selection log record for replay. */
  selectionId?: string;
  selectorMode?: 'llm' | 'local';
  selectorFallbackReason?: string;
  selectorLatencyMs?: number;
  selectorInputTokens?: number;
  selectorOutputTokens?: number;
  rewriteStatements?: number;
  rewriteInputTokens?: number;
  rewriteOutputTokens?: number;
  rewriteLatencyMs?: number;
  rewriteFailure?: string;
  /** Budget minus delivered tokens (estimated). */
  unusedTokens?: number;
}

export interface SessionSummary {
  date: string;
  turns: number;
  totalTokens: number;
  avgTokens: number;
}

export interface MetricsSummary {
  totalTurns: number;
  totalTokens: number;
  avgTokensPerTurn: number;
  avgMemoriesPerTurn: number;
  avgDurationMs: number;
  sessions: SessionSummary[];
  topMemories: Array<{ id: string; count: number }>;
  dailyTokens: Array<{ date: string; tokens: number }>;
}

export interface MetricsStorageOptions {
  path?: string;
}

export async function recordInjection(
  record: InjectionRecord,
  opts?: MetricsStorageOptions,
): Promise<void> {
  const metricsPath = opts?.path ?? METRICS_PATH;
  try {
    await mkdir(dirname(metricsPath), { recursive: true });

    let lines: string[] = [];
    try {
      const raw = await readFile(metricsPath, 'utf-8');
      lines = raw.trim().split('\n').filter(Boolean);
    } catch {
      // file doesn't exist yet — start fresh
    }

    lines.push(JSON.stringify(record));

    // Rolling cap — keep newest MAX_RECORDS
    if (lines.length > MAX_RECORDS) lines = lines.slice(lines.length - MAX_RECORDS);

    await writeFile(metricsPath, lines.join('\n') + '\n', 'utf-8');
  } catch {
    // never let a metrics write break the hook
  }
}

export async function readMetrics(
  opts?: MetricsStorageOptions,
): Promise<InjectionRecord[]> {
  const metricsPath = opts?.path ?? METRICS_PATH;
  try {
    const raw = await readFile(metricsPath, 'utf-8');
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as InjectionRecord);
  } catch {
    return [];
  }
}

/**
 * Memory IDs injected into one session between `fromMs` and `toMs`, in first
 * injection order. Records without a session ID cannot be attributed and are
 * skipped.
 */
export async function readSessionInjections(
  sessionId: string,
  fromMs: number,
  toMs: number,
  opts?: MetricsStorageOptions,
): Promise<string[]> {
  const ids = new Set<string>();
  for (const record of await readMetrics(opts)) {
    if (record.sessionId !== sessionId) continue;
    const ts = Date.parse(record.ts);
    if (!Number.isFinite(ts) || ts < fromMs || ts > toMs) continue;
    for (const id of record.memoryIds) ids.add(id);
    for (const id of record.carriedIds ?? []) ids.add(id);
  }
  return [...ids];
}

export function summarize(records: InjectionRecord[]): MetricsSummary {
  if (records.length === 0) {
    return { totalTurns: 0, totalTokens: 0, avgTokensPerTurn: 0, avgMemoriesPerTurn: 0, avgDurationMs: 0, sessions: [], topMemories: [], dailyTokens: [] };
  }

  const sorted = [...records].sort((a, b) => a.ts.localeCompare(b.ts));

  const totalTokens = sorted.reduce((s, r) => s + r.estimatedTokens, 0);
  const totalMemories = sorted.reduce((s, r) => s + r.memoryCount, 0);
  const totalDuration = sorted.reduce((s, r) => s + r.durationMs, 0);

  // Session grouping: gap > 30 min = new session
  const sessionMap = new Map<string, { turns: number; tokens: number }>();
  let sessionStart = new Date(sorted[0].ts).getTime();
  let sessionDate = sorted[0].ts.slice(0, 10);
  let curTokens = 0;
  let curTurns = 0;

  const flushSession = () => {
    if (curTurns === 0) return;
    const existing = sessionMap.get(sessionDate) ?? { turns: 0, tokens: 0 };
    sessionMap.set(sessionDate, { turns: existing.turns + curTurns, tokens: existing.tokens + curTokens });
  };

  for (const r of sorted) {
    const ts = new Date(r.ts).getTime();
    if (ts - sessionStart > SESSION_GAP_MS) {
      flushSession();
      curTokens = 0;
      curTurns = 0;
    }
    sessionStart = ts;
    sessionDate = r.ts.slice(0, 10);
    curTokens += r.estimatedTokens;
    curTurns++;
  }
  flushSession();

  const sessions: SessionSummary[] = [...sessionMap.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 14)
    .map(([date, { turns, tokens }]) => ({
      date,
      turns,
      totalTokens: tokens,
      avgTokens: Math.round(tokens / turns),
    }));

  // Top injected memory IDs
  const idCounts = new Map<string, number>();
  for (const r of sorted) {
    for (const id of r.memoryIds) {
      idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    }
  }
  const topMemories = [...idCounts.entries()]
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5)
    .map(([id, count]) => ({ id, count }));

  // Daily token totals for sparkline — last 14 days
  const dailyMap = new Map<string, number>();
  for (const r of sorted) {
    const d = r.ts.slice(0, 10);
    dailyMap.set(d, (dailyMap.get(d) ?? 0) + r.estimatedTokens);
  }
  const dailyTokens = [...dailyMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-14)
    .map(([date, tokens]) => ({ date, tokens }));

  return {
    totalTurns: sorted.length,
    totalTokens,
    avgTokensPerTurn: Math.round(totalTokens / sorted.length),
    avgMemoriesPerTurn: Math.round((totalMemories / sorted.length) * 10) / 10,
    avgDurationMs: Math.round(totalDuration / sorted.length),
    sessions,
    topMemories,
    dailyTokens,
  };
}

const SPARK_CHARS = '▁▂▃▄▅▆▇█';

export function sparkline(values: number[]): string {
  if (values.length === 0) return '';
  const max = Math.max(...values);
  if (max === 0) return SPARK_CHARS[0].repeat(values.length);
  return values
    .map((v) => SPARK_CHARS[Math.min(SPARK_CHARS.length - 1, Math.floor((v / max) * SPARK_CHARS.length))])
    .join('');
}
