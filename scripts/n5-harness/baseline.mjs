#!/usr/bin/env node
// Capture the N5 baseline against the current build. Failures are recorded, not fatal.
// Usage: pnpm build && node scripts/n5-harness/baseline.mjs [--out scripts/n5-harness/baseline.json]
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
    note: 'Unmodified code (pre-N5). Keyword only, selector off, throwaway HOME and NEXUS_SESSION_DIR. Correction, upgrade, summary-refresh and legacy-state scenarios are expected to fail here.',
  },
  results: report.results.map(({ name, title, status, checks, turns, error }) => ({ name, title, status, turns, checks, ...(error ? { error } : {}) })),
};
writeFileSync(out, JSON.stringify(baseline, null, 2) + '\n');
console.log(`baseline: ${out}`);
