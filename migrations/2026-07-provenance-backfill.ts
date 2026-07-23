/**
 * Backfill synthetic 'created' provenance events for all existing memories.
 *
 * Idempotent: skips any memory that already has a 'created' event in the log.
 * Run with --dry-run to preview without writing.
 *
 * Usage:
 *   npx tsx migrations/2026-07-provenance-backfill.ts
 *   npx tsx migrations/2026-07-provenance-backfill.ts --dry-run
 */
import { readAllMemories, getVaultPath } from '../src/vault.js';
import { backfillProvenance } from '../src/provenance.js';

const dryRun = process.argv.includes('--dry-run');

async function run(): Promise<void> {
  const vaultPath = await getVaultPath();
  const memories = await readAllMemories(vaultPath);

  console.log(`Vault: ${vaultPath}`);
  console.log(`Memories: ${memories.length}`);
  if (dryRun) console.log('DRY RUN — no events will be written\n');

  const { written, skipped } = await backfillProvenance(vaultPath, memories, { dryRun });
  if (dryRun) {
    for (const event of written) console.log(`  would write: ${JSON.stringify(event)}`);
  }

  console.log(`\nBackfill complete.`);
  console.log(`  Written: ${written.length}`);
  console.log(`  Skipped (already had created event): ${skipped}`);
  if (dryRun) console.log('\n(dry run — nothing written)');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
