#!/usr/bin/env node
// Capture the N4 baseline against the current build: ids, response bytes and approximate tokens
// for a title lookup, a benefits comparison and a personal save then recall.
// Usage: pnpm build && node scripts/n4-harness/baseline.mjs [--out scripts/n4-harness/baseline.json]
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_HASH, MEMORIES, NEVER_IDS } from './fixtures.mjs';
import { buildRevision, policyRetired } from './lib.mjs';
import { QUERIES, makeCtx, measureAll } from './run.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--out');
const out = i >= 0 ? process.argv[i + 1] : join(here, 'baseline.json');

const ctx = await makeCtx();
const measurements = await measureAll(ctx);
await ctx.cleanup();

const baseline = {
  meta: {
    revision: buildRevision(),
    fixtureHash: FIXTURE_HASH,
    policyRetired: policyRetired(),
    memories: MEMORIES.length,
    neverRecords: NEVER_IDS,
    queries: QUERIES,
    note: 'Unmodified code. MCP over stdio, throwaway HOME, deterministic stub embeddings, no network. Tokens use estimateTokens from dist/context.js. Today search and similar return full bodies, and never records are hidden.',
  },
  measurements,
};
writeFileSync(out, JSON.stringify(baseline, null, 2) + '\n');
console.log(`baseline: ${out} (revision ${baseline.meta.revision})`);
