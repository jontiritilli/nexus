#!/usr/bin/env node
// Regenerates expansions.json: one real rewrite per fixture query, with token usage and latency.
// Calls the configured Claude provider (30 short haiku requests). Fictional queries only.
// The harness replays this file offline, so run this only when the rewrite prompt changes.
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Q } from './dataset.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { rewriteQuery } = await import(pathToFileURL(join(ROOT, 'dist', 'query-rewrite.js')).href);
const out = {};
let input = 0, output = 0, calls = 0, failures = 0;
const latencies = [];
for (const [qid, , text] of Q) {
  const r = await rewriteQuery(text);
  out[qid] = { statements: r.statements, inputTokens: r.inputTokens ?? null, outputTokens: r.outputTokens ?? null, latencyMs: r.latencyMs, failure: r.failureReason ?? null };
  if (r.failureReason) failures += 1;
  if (r.inputTokens !== undefined) { input += r.inputTokens; output += r.outputTokens ?? 0; calls += 1; latencies.push(r.latencyMs); }
}
latencies.sort((a, b) => a - b);
const summary = {
  queries: Q.length, failures,
  meanInputTokens: Math.round(input / Math.max(1, calls)), meanOutputTokens: Math.round(output / Math.max(1, calls)),
  p50LatencyMs: latencies[Math.floor(latencies.length / 2)], maxLatencyMs: latencies[latencies.length - 1],
};
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'expansions.json'), JSON.stringify({ summary, expansions: out }, null, 2) + '\n');
console.log(JSON.stringify(summary));
