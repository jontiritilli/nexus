import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { analyzeVault, type AnalyzeVaultOptions } from './audit.js';
import {
  applyAuditPlan,
  auditArtifactPaths,
  reviewAuditPlan,
  type ApplyAuditPlanOptions,
} from './audit-apply.js';
import { writeAuditPlan, type AuditActionType } from './audit-plan.js';
import { invalidateCache } from './vault.js';

export interface AuditRunOptions {
  /** Write changes. Without it the run only reports what each pass would approve. */
  apply?: boolean;
  /** Run against a temporary copy of the vault and leave the live vault untouched. */
  rehearse?: boolean;
  /** Keep the rehearsal copy for inspection instead of deleting it. */
  keepRehearsal?: boolean;
  /** Only auto-approve these action types; others stay pending. */
  types?: AuditActionType[];
  maxPasses?: number;
  analyze?: Pick<AnalyzeVaultOptions, 'semantic' | 'semanticThreshold' | 'embedder' | 'nowMs'>;
  applyOptions?: Pick<ApplyAuditPlanOptions, 'rebuildAffected' | 'verifyRetrieval'>;
  /** Directory for this run's plans; defaults to `_migrations/runs/<run id>` in the vault. */
  runDir?: string;
}

export interface AuditRunPass {
  pass: number;
  plan_path: string;
  plan_hash: string;
  proposed: number;
  approved: Partial<Record<AuditActionType, number>>;
  approved_total: number;
  report_path?: string;
}

export interface AuditRunReport {
  vault_path: string;
  rehearsal: boolean;
  rehearsal_path?: string;
  applied: boolean;
  passes: AuditRunPass[];
  /** Actions left for human review after the final pass, by type. */
  pending: Partial<Record<AuditActionType, number>>;
  pending_total: number;
  final_plan_path?: string;
  stopped: 'converged' | 'preview' | 'max-passes';
}

const DEFAULT_MAX_PASSES = 5;

function countByType(types: AuditActionType[]): Partial<Record<AuditActionType, number>> {
  return types.reduce<Partial<Record<AuditActionType, number>>>((counts, type) => {
    counts[type] = (counts[type] ?? 0) + 1;
    return counts;
  }, {});
}

/**
 * Bring the whole vault up to date by repeating analyze → approve safe →
 * apply until no low-risk, review-free actions remain. Each pass is an
 * ordinary audit plan with its own snapshot, journal, and rollback report;
 * everything that needs judgment is left pending in the final plan.
 */
export async function runAudit(
  vaultPath: string,
  options: AuditRunOptions = {},
): Promise<AuditRunReport> {
  if (!options.rehearse) return runPasses(resolve(vaultPath), options, false);

  const copy = await mkdtemp(join(tmpdir(), 'nexus-audit-rehearsal-'));
  const previousVaultPath = process.env.NEXUS_VAULT_PATH;
  try {
    await cp(resolve(vaultPath), copy, { recursive: true });
    // Apply refuses any vault other than the configured one, so point the
    // configuration at the copy for the duration of the rehearsal.
    process.env.NEXUS_VAULT_PATH = copy;
    invalidateCache();
    const report = await runPasses(copy, options, true);
    return { ...report, rehearsal_path: options.keepRehearsal ? copy : undefined };
  } finally {
    if (previousVaultPath === undefined) delete process.env.NEXUS_VAULT_PATH;
    else process.env.NEXUS_VAULT_PATH = previousVaultPath;
    invalidateCache();
    if (!options.keepRehearsal) await rm(copy, { recursive: true, force: true });
  }
}

async function runPasses(
  vaultPath: string,
  options: AuditRunOptions,
  rehearsal: boolean,
): Promise<AuditRunReport> {
  const maxPasses = options.maxPasses ?? DEFAULT_MAX_PASSES;
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = resolve(options.runDir ?? join(vaultPath, '_migrations', 'runs', runId));
  const allowedTypes = options.types?.length ? new Set(options.types) : undefined;
  const passes: AuditRunPass[] = [];
  let pending: AuditActionType[] = [];
  let finalPlanPath: string | undefined;
  let stopped: AuditRunReport['stopped'] = 'max-passes';

  for (let pass = 1; pass <= maxPasses; pass++) {
    invalidateCache();
    const analysis = await analyzeVault(vaultPath, options.analyze);
    const planPath = join(runDir, `pass-${pass}.json`);
    await writeAuditPlan(planPath, analysis.plan);
    finalPlanPath = planPath;

    const approvable = analysis.plan.actions.filter((action) => (
      !action.review_required
      && action.risk === 'low'
      && (!allowedTypes || allowedTypes.has(action.action_type))
    ));
    pending = analysis.plan.actions
      .filter((action) => !approvable.includes(action))
      .map((action) => action.action_type);

    const record: AuditRunPass = {
      pass,
      plan_path: planPath,
      plan_hash: analysis.plan.plan_hash,
      proposed: analysis.plan.actions.length,
      approved: countByType(approvable.map((action) => action.action_type)),
      approved_total: approvable.length,
    };
    passes.push(record);

    if (!approvable.length) {
      stopped = 'converged';
      break;
    }
    if (!options.apply) {
      stopped = 'preview';
      break;
    }

    const reviewed = await reviewAuditPlan(planPath, {
      approve: approvable.map((action) => action.action_id),
    });
    record.plan_hash = reviewed.plan_hash;
    const report = await applyAuditPlan(planPath, vaultPath, options.applyOptions);
    record.report_path = auditArtifactPaths(vaultPath, report.plan_hash).report;
  }

  return {
    vault_path: vaultPath,
    rehearsal,
    applied: Boolean(options.apply),
    passes,
    pending: countByType(pending),
    pending_total: pending.length,
    final_plan_path: finalPlanPath,
    stopped,
  };
}
