import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { analyzeVault, type AnalyzeVaultOptions } from './audit.js';
import {
  applyAuditPlan,
  auditArtifactPaths,
  reviewAuditPlan,
  rollbackAuditApply,
  type ApplyAuditPlanOptions,
  type RollbackAuditOptions,
} from './audit-apply.js';
import { fingerprintVault, writeAuditPlan, type AuditPlan } from './audit-plan.js';
import { invalidateCache } from './vault.js';

/**
 * N4 injection policy migration, built on the ordinary audit flow. Analyze emits one
 * `policy-migration` action per record stored with the retired `never` policy; a person
 * reviews and approves them; apply snapshots, journals, and can resume; rollback restores
 * the snapshot bytes, so `never` comes back exactly as stored without any write that
 * accepts the legacy value.
 */

export interface PolicyMigrationRecord {
  id: string;
  summary: string;
  file_path: string;
}

/** Counts and ids only. Bodies never enter a plan, so a preview cannot print one. */
export interface PolicyMigrationPreview {
  total: number;
  by_sensitivity: Record<string, number>;
  restricted: PolicyMigrationRecord[];
}

export function summarizePolicyMigration(plan: AuditPlan): PolicyMigrationPreview {
  const preview: PolicyMigrationPreview = { total: 0, by_sensitivity: {}, restricted: [] };
  for (const action of plan.actions) {
    if (action.action_type !== 'policy-migration') continue;
    for (const id of action.memory_ids) {
      const state = action.before[id];
      if (!state) continue;
      preview.total++;
      preview.by_sensitivity[state.sensitivity] = (preview.by_sensitivity[state.sensitivity] ?? 0) + 1;
      if (state.sensitivity === 'restricted') {
        preview.restricted.push({ id, summary: state.summary, file_path: state.file_path });
      }
    }
  }
  preview.restricted.sort((left, right) => left.id.localeCompare(right.id));
  return preview;
}

const SUMMARY_WIDTH = 120;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > SUMMARY_WIDTH ? `${flat.slice(0, SUMMARY_WIDTH - 3)}...` : flat;
}

export function formatPolicyMigrationPreview(preview: PolicyMigrationPreview): string[] {
  if (!preview.total) return ['No records use the retired "never" injection policy. Nothing to migrate.'];
  const lines = [
    `${preview.total} record${preview.total === 1 ? '' : 's'} use the retired "never" policy and would become "on_request":`,
  ];
  for (const [sensitivity, count] of Object.entries(preview.by_sensitivity).sort()) {
    lines.push(`  ${sensitivity}: ${count}`);
  }
  if (preview.restricted.length) {
    lines.push(
      '',
      `Restricted records (${preview.restricted.length}) become retrievable by agents on request; they still never enter automatic prompts:`,
    );
    for (const record of preview.restricted) {
      lines.push(`  ${record.id}  ${clip(record.summary) || '(no summary)'}`);
    }
  }
  return lines;
}

export async function analyzePolicyMigration(
  vaultPath: string,
  options: Pick<AnalyzeVaultOptions, 'generatedAt' | 'build'> = {},
): Promise<AuditPlan> {
  return (await analyzeVault(vaultPath, { ...options, semantic: false, policyMigrationOnly: true })).plan;
}

export interface PolicyMigrationRehearsal {
  rehearsal_path?: string;
  preview: PolicyMigrationPreview;
  applied: number;
  /** Actions a second analysis still found after apply; zero means the run is repeatable. */
  remaining_after_apply: number;
  /** True when rollback restored the copy byte for byte. */
  rollback_restored: boolean;
}

/** Run the whole migration on a temporary copy of the vault; the live vault is untouched. */
export async function rehearsePolicyMigration(
  vaultPath: string,
  options: {
    keep?: boolean;
    rollbackRebuild?: RollbackAuditOptions['rebuild'];
    applyOptions?: Pick<ApplyAuditPlanOptions, 'rebuildAffected' | 'verifyRetrieval'>;
  } = {},
): Promise<PolicyMigrationRehearsal> {
  const copy = await mkdtemp(join(tmpdir(), 'nexus-policy-rehearsal-'));
  const previousVaultPath = process.env.NEXUS_VAULT_PATH;
  try {
    await cp(resolve(vaultPath), copy, { recursive: true });
    // Apply refuses any vault other than the configured one.
    process.env.NEXUS_VAULT_PATH = copy;
    invalidateCache();
    const originalFingerprint = (await fingerprintVault(copy)).fingerprint;
    const plan = await analyzePolicyMigration(copy);
    const preview = summarizePolicyMigration(plan);
    const planPath = join(copy, '_migrations', 'rehearsal-plan.json');
    await writeAuditPlan(planPath, plan);
    let applied = 0;
    let remaining = 0;
    let restored = true;
    if (plan.actions.length) {
      await reviewAuditPlan(planPath, { approveTypes: ['policy-migration'] });
      const report = await applyAuditPlan(planPath, copy, options.applyOptions);
      applied = report.completed_action_ids.length;
      invalidateCache();
      remaining = (await analyzePolicyMigration(copy)).actions.length;
      const reportPath = auditArtifactPaths(copy, report.plan_hash).report;
      await rollbackAuditApply(reportPath, copy, { rebuild: options.rollbackRebuild });
      invalidateCache();
      restored = (await fingerprintVault(copy)).fingerprint === originalFingerprint;
    }
    return {
      rehearsal_path: options.keep ? copy : undefined,
      preview,
      applied,
      remaining_after_apply: remaining,
      rollback_restored: restored,
    };
  } finally {
    if (previousVaultPath === undefined) delete process.env.NEXUS_VAULT_PATH;
    else process.env.NEXUS_VAULT_PATH = previousVaultPath;
    invalidateCache();
    if (!options.keep) await rm(copy, { recursive: true, force: true });
  }
}
