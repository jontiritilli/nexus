#!/usr/bin/env node
// Capture the N3 baseline: today's local behavior only, with warm and cold latency.
// Usage: pnpm build && node scripts/n3-harness/baseline.mjs [--out scripts/n3-harness/baseline.json]
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { printReport, runAll } from './run.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--out');
const out = i >= 0 ? process.argv[i + 1] : join(here, 'baseline.json');

const report = await runAll({ mode: 'local', latency: true });
printReport(report);

const baseline = {
  meta: { ...report.meta, note: 'Local ranking only. NEXUS_CONTEXT_SELECTOR unset, keyword-only, throwaway HOME.' },
  scenarios: report.results
    .filter((r) => r.status !== 'skipped')
    .map((r) => ({
      name: r.name,
      status: r.status,
      knownGaps: r.knownGaps,
      metrics: r.metrics,
      extra: r.extra,
      latency: r.latency,
    })),
};
writeFileSync(out, JSON.stringify(baseline, null, 2) + '\n');
console.log(`baseline: ${out}`);
process.exit(report.results.some((r) => r.status === 'fail') ? 1 : 0);
