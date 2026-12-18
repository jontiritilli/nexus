#!/usr/bin/env node
// Capture the N7 baseline against the current build. Failures and pending steps are recorded, not fatal.
// Usage: pnpm build && node scripts/n7-harness/baseline.mjs [--out scripts/n7-harness/baseline.json]
// Run this on pre-N7 code (current main). After N7 merges, do not re-capture: the point is to compare.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { printReport, runAll } from './run.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--out');
const out = i >= 0 ? process.argv[i + 1] : join(here, 'baseline.json');

const report = await runAll();
printReport(report);
const baseline = {
  meta: {
    ...report.meta,
    note: 'Captured on main before any N7 package (no lifecycle, tombstones, conflict resolution, retract, autonomous merge or corroboration). Stub model on loopback, deterministic embeddings, throwaway HOME. fail = N7 behavior driven for real and absent; pending = needs an N7 library function that does not exist yet. Both are expected here.',
  },
  results: report.results.map(({ name, title, status, pendingChecks, checks }) => ({ name, title, status, pendingChecks, checks })),
};
writeFileSync(out, JSON.stringify(baseline, null, 2) + '\n');
console.log(`baseline: ${out}`);
