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
import { logEvent, readEvents } from '../src/provenance.js';

const dryRun = process.argv.includes('--dry-run');

async function run(): Promise<void> {
  const vaultPath = await getVaultPath();
  const memories = await readAllMemories(vaultPath);

  console.log(`Vault: ${vaultPath}`);
  console.log(`Memories: ${memories.length}`);
  if (dryRun) console.log('DRY RUN — no events will be written\n');

  const existing = await readEvents(vaultPath);
  const alreadyBackfilled = new Set(
    existing
      .filter((e) => e.event === 'created')
      .map((e) => e.memory_id),
  );

  let written = 0;
  let skipped = 0;

  for (const m of memories) {
    if (alreadyBackfilled.has(m.id)) {
      skipped++;
      continue;
    }
    const event = {
      ts: m.created || new Date().toISOString(),
      memory_id: m.id,
      event: 'created' as const,
      ...(m.source ? { source: m.source } : {}),
      ...(m.session_id ? { session_id: m.session_id } : {}),
    };
    if (!dryRun) {
      await logEvent(vaultPath, event);
    } else {
      console.log(`  would write: ${JSON.stringify(event)}`);
    }
    written++;
  }

  console.log(`\nBackfill complete.`);
  console.log(`  Written: ${written}`);
  console.log(`  Skipped (already had created event): ${skipped}`);
  if (dryRun) console.log('\n(dry run — nothing written)');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
