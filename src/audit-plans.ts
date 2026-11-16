import { access, lstat, readdir, rm, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { auditArtifactPaths } from './audit-apply.js';
import { fingerprintVault, readAuditPlan } from './audit-plan.js';

/** Where `audit analyze` writes plans unless `-o` says otherwise. */
export function auditPlansDir(vaultPath: string): string {
  return join(vaultPath, '_migrations', 'plans');
}

export interface AuditPlanListing {
  path: string;
  /** `analyze` plans live in the plans directory; `run` plans are left by `audit run` and dreaming. */
  source: 'analyze' | 'run';
  modifiedMs: number;
  valid: boolean;
  error?: string;
  planHash?: string;
  total: number;
  approved: number;
  pending: number;
  rejected: number;
  /** An apply report exists for this plan. */
  applied: boolean;
  /** The vault has changed since the plan was made, so apply would refuse it. */
  stale: boolean;
}

async function jsonFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.json')).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function candidatePlans(vaultPath: string): Promise<Array<{ path: string; source: AuditPlanListing['source'] }>> {
  const candidates: Array<{ path: string; source: AuditPlanListing['source'] }> = [];
  for (const path of await jsonFiles(auditPlansDir(vaultPath))) candidates.push({ path, source: 'analyze' });
  const runsDir = join(vaultPath, '_migrations', 'runs');
  let runs: string[] = [];
  try {
    runs = await readdir(runsDir);
  } catch {
    // No runs yet.
  }
  for (const run of runs) {
    for (const path of await jsonFiles(join(runsDir, run))) {
      if (/^pass-\d+\.json$/.test(path.split('/').pop() ?? '')) candidates.push({ path, source: 'run' });
    }
  }
  return candidates;
}

/**
 * Plans the user can act on, newest first. Applied plans and plans with no
 * actions are left out unless `all` is set, since there is nothing to choose
 * them for.
 */
export async function listAuditPlans(
  vaultPath: string,
  opts: { all?: boolean; limit?: number } = {},
): Promise<AuditPlanListing[]> {
  const withTimes = await Promise.all((await candidatePlans(vaultPath)).map(async (candidate) => ({
    ...candidate,
    modifiedMs: (await stat(candidate.path)).mtimeMs,
  })));
  withTimes.sort((left, right) => right.modifiedMs - left.modifiedMs);

  let currentFingerprint: string | undefined;
  const listings: AuditPlanListing[] = [];
  for (const candidate of withTimes) {
    try {
      const plan = await readAuditPlan(candidate.path);
      const applied = await exists(auditArtifactPaths(vaultPath, plan.plan_hash).report);
      if (!opts.all && (applied || plan.actions.length === 0)) continue;
      currentFingerprint ??= (await fingerprintVault(vaultPath)).fingerprint;
      const count = (decision: string) => plan.actions.filter((action) => action.decision === decision).length;
      listings.push({
        ...candidate,
        valid: true,
        planHash: plan.plan_hash,
        total: plan.actions.length,
        approved: count('approved'),
        pending: count('pending'),
        rejected: count('rejected'),
        applied,
        stale: !applied && plan.vault_fingerprint !== currentFingerprint,
      });
    } catch (error) {
      listings.push({
        ...candidate,
        valid: false,
        error: error instanceof Error ? error.message : String(error),
        total: 0,
        approved: 0,
        pending: 0,
        rejected: 0,
        applied: false,
        stale: false,
      });
    }
    if (opts.limit && listings.length >= opts.limit) break;
  }
  return listings;
}

function formatWhen(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatPlanListing(listing: AuditPlanListing, index: number, vaultPath: string): string {
  const label = `${String(index + 1).padStart(2)})`;
  const where = relative(vaultPath, listing.path);
  if (!listing.valid) {
    return `${label} ${formatWhen(listing.modifiedMs)}  unreadable: ${listing.error}\n      ${where}`;
  }
  const flags = [
    listing.applied ? 'applied' : '',
    listing.stale ? 'stale: vault changed since this plan' : '',
  ].filter(Boolean);
  return [
    `${label} ${formatWhen(listing.modifiedMs)}  ${listing.source.padEnd(7)} ${listing.total} actions: ${listing.approved} approved, ${listing.pending} pending, ${listing.rejected} rejected${flags.length ? `  [${flags.join('; ')}]` : ''}`,
    `      ${where}`,
  ].join('\n');
}

/**
 * Pick a plan when the command was given no path: list them, then ask for a
 * number. Without a terminal it prints the list and refuses, so scripts never
 * wait on input.
 */
export async function choosePlanPath(
  vaultPath: string,
  opts: { command: string; all?: boolean; limit?: number },
): Promise<string> {
  const listings = await listAuditPlans(vaultPath, { all: opts.all, limit: opts.limit ?? 10 });
  if (!listings.length) {
    throw new Error(`No audit plans found. Create one with: nexus audit analyze${opts.all ? '' : ' (or add --all to include applied plans)'}`);
  }
  console.log('Audit plans, newest first:\n');
  listings.forEach((listing, index) => console.log(formatPlanListing(listing, index, vaultPath)));
  console.log('');
  if (!process.stdin.isTTY) {
    throw new Error(`Pass a plan path: nexus audit ${opts.command} <plan>`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question(`Choose a plan [1-${listings.length}], or q to cancel: `).catch(() => 'q')).trim().toLowerCase();
      if (answer === 'q' || answer === '') throw new Error('Cancelled.');
      const choice = Number(answer);
      const listing = Number.isInteger(choice) ? listings[choice - 1] : undefined;
      if (!listing) {
        console.log(`Enter a number from 1 to ${listings.length}.`);
        continue;
      }
      if (!listing.valid) {
        console.log('That plan cannot be read. Choose another.');
        continue;
      }
      return listing.path;
    }
  } finally {
    rl.close();
  }
}

/** `7d`, `12h`, or `30m` as milliseconds. */
export function parseAge(value: string): number {
  const match = /^(\d+)([dhm])$/.exec(value.trim());
  if (!match) throw new Error(`Invalid age "${value}". Use a number and a unit, such as 7d, 12h, or 30m.`);
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 }[match[2] as 'd' | 'h' | 'm'];
  return Number(match[1]) * unit;
}

export interface CleanedPlan {
  path: string;
  kind: 'plan' | 'run';
  bytes: number;
}

async function treeStats(path: string): Promise<{ newestMs: number; bytes: number }> {
  const info = await lstat(path);
  let newestMs = info.mtimeMs;
  let bytes = info.isFile() ? info.size : 0;
  if (info.isDirectory()) {
    for (const name of await readdir(path)) {
      const child = await treeStats(join(path, name));
      newestMs = Math.max(newestMs, child.newestMs);
      bytes += child.bytes;
    }
  }
  return { newestMs, bytes };
}

/**
 * Delete plans saved by `audit analyze` and the per-run plan folders left by
 * `audit run` and dreaming once they are older than `olderThanMs`. Reports,
 * journals, and snapshots are never touched: rollback depends on them. Refuses
 * while a dream run holds its lock, since that run is writing into the same
 * folders.
 */
export async function cleanAuditPlans(
  vaultPath: string,
  opts: { olderThanMs: number; dryRun?: boolean; nowMs?: number },
): Promise<CleanedPlan[]> {
  if (await exists(join(vaultPath, '_migrations', 'dream.lock'))) {
    throw new Error('A dream run is in progress. Try again when it finishes.');
  }
  const cutoff = (opts.nowMs ?? Date.now()) - opts.olderThanMs;
  const targets: Array<{ path: string; kind: CleanedPlan['kind'] }> = [];
  for (const path of await jsonFiles(auditPlansDir(vaultPath))) targets.push({ path, kind: 'plan' });
  const runsDir = join(vaultPath, '_migrations', 'runs');
  try {
    for (const entry of await readdir(runsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) targets.push({ path: join(runsDir, entry.name), kind: 'run' });
    }
  } catch {
    // No runs yet.
  }

  const removed: CleanedPlan[] = [];
  for (const target of targets) {
    const { newestMs, bytes } = await treeStats(target.path);
    if (newestMs >= cutoff) continue;
    if (!opts.dryRun) await rm(target.path, { recursive: true, force: true });
    removed.push({ ...target, bytes });
  }
  return removed.sort((left, right) => left.path.localeCompare(right.path));
}
