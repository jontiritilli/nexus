#!/usr/bin/env node
// N5 functional harness. Drives the built CLI hook ("Resend corrected facts once") in a throwaway HOME.
// Usage: node scripts/n5-harness/run.mjs [--out file] [--compare baseline.json] [--only name] [--no-fail]
// Delivered forms and markers are read from hook output, not from internal state. The state file is
// read or seeded only by the legacy-state and concurrency scenarios, in a shape agnostic way.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { EDITED, FIXTURE_HASH, MEMORIES, SENSITIVE, TOPICS, buildFixtureHome, byId, memoryFile, memoryPath } from './fixtures.mjs';
import {
  ROOT, baseEnv, buildRevision, count, disclosed, entry, idsInState, idsOf, listFiles, logFiles, parseHook, run, summarizeTurn,
} from './lib.mjs';

const ROLE_Q = 'employer on-call rotation';
const TITLE_Q = 'job title';
const TIGHT = 120; // role-title fits only as its summary
const TIGHTER = 100; // one summary fits, a second does not
const roleDef = byId('role-title');
const ROLE = 'role-title';

/** One isolated HOME, vault and session dir, plus helpers bound to them. */
function makeCtx() {
  const { home, vault } = buildFixtureHome();
  const env = baseEnv(home, vault);
  const checks = [];
  const turns = [];
  const ctx = {
    home, vault, env, checks, turns,
    sessionDir: env.NEXUS_SESSION_DIR,
    check(name, ok, detail) { checks.push({ name, ok: Boolean(ok), ...(detail !== undefined ? { detail } : {}) }); },
    /** One hook turn. Recorded in the report under `label`. */
    async hook(label, query, { session = 's1', budget } = {}) {
      const input = JSON.stringify({ prompt: query, ...(session ? { session_id: session } : {}) });
      const args = ['context', '--hook', ...(budget ? ['--budget', String(budget)] : [])];
      const result = await run(args, { env, input, cwd: home });
      const turn = { result, ...parseHook(result) };
      turns.push(summarizeTurn(label, turn, { query, ...(budget ? { budget } : {}) }));
      if (result.status !== 0) checks.push({ name: `${label}: exit code 0`, ok: false, detail: result.status });
      return turn;
    },
    edit(d, over) { writeFileSync(memoryPath(vault, d), memoryFile(d, over)); },
    statePath: (session = 's1') => join(env.NEXUS_SESSION_DIR, `${session}.json`),
    cleanup() { rmSync(home, { recursive: true, force: true }); },
  };
  return ctx;
}

const silent = (ctx, name, turn) => ctx.check(`${name}: sends nothing`, turn.empty, idsOf(turn));
const asOnly = (turn, id) => idsOf(turn).length === 1 && idsOf(turn)[0] === id;

const SCENARIOS = [];
const scenario = (name, title, fn) => SCENARIOS.push({ name, title, fn });

scenario('1-correction-once', 'Edited record resent exactly once with the updated marker', async (ctx) => {
  const t1 = await ctx.hook('t1 first delivery', ROLE_Q);
  ctx.check('t1 delivers role-title in full', asOnly(t1, ROLE) && entry(t1, ROLE)?.form === 'full', t1.delivered);
  ctx.edit(roleDef, EDITED);
  const t2 = await ctx.hook('t2 after employer edit', ROLE_Q);
  ctx.check('t2 delivers the corrected record exactly once', count(t2, ROLE) === 1, idsOf(t2));
  ctx.check('t2 entry carries the updated marker', entry(t2, ROLE)?.marker === 'updated', entry(t2, ROLE)?.line);
  ctx.check('t2 carries the new employer, not the old', t2.text.includes('Marrowdale Labs') && !t2.text.includes('Quillfeather'));
  const t3 = await ctx.hook('t3 repeat', ROLE_Q);
  silent(ctx, 't3', t3);
});

scenario('2-summary-upgrade', 'Summary-only delivery upgraded to full text once, never downgraded', async (ctx) => {
  const t1 = await ctx.hook('t1 tight budget', ROLE_Q, { budget: TIGHT });
  ctx.check('t1 delivers the summary form', asOnly(t1, ROLE) && entry(t1, ROLE)?.form === 'summary', t1.delivered);
  ctx.check('t1 does not carry the body-only detail', !t1.text.includes(roleDef.tail));
  const t2 = await ctx.hook('t2 bigger budget', ROLE_Q);
  ctx.check('t2 delivers the full text once', count(t2, ROLE) === 1 && entry(t2, ROLE)?.form === 'full', t2.delivered);
  ctx.check('t2 entry carries the full-text marker', entry(t2, ROLE)?.marker === 'upgraded', entry(t2, ROLE)?.line);
  const t3 = await ctx.hook('t3 repeat', ROLE_Q);
  silent(ctx, 't3', t3);
  const t4 = await ctx.hook('t4 tight budget after full', ROLE_Q, { budget: TIGHT });
  silent(ctx, 't4 (full never downgraded)', t4);
});

scenario('3-summary-edit-refresh', 'Edit of a summary-only delivered record refreshes once', async (ctx) => {
  const t1 = await ctx.hook('t1 tight budget', ROLE_Q, { budget: TIGHT });
  ctx.check('t1 delivers the summary form', asOnly(t1, ROLE) && entry(t1, ROLE)?.form === 'summary', t1.delivered);
  ctx.edit(roleDef, { summary: EDITED.summary });
  const t2 = await ctx.hook('t2 after summary edit', ROLE_Q, { budget: TIGHT });
  ctx.check('t2 delivers the record once', count(t2, ROLE) === 1, idsOf(t2));
  ctx.check('t2 carries the updated marker', entry(t2, ROLE)?.marker === 'updated', entry(t2, ROLE)?.line);
  ctx.check('t2 shows the new summary', t2.text.includes('Marrowdale Labs') && !t2.text.includes('Quillfeather'));
  const t3 = await ctx.hook('t3 repeat', ROLE_Q, { budget: TIGHT });
  silent(ctx, 't3', t3);
});

scenario('4-metadata-touch', 'Metadata-only rewrite sends nothing', async (ctx) => {
  const t1 = await ctx.hook('t1 first delivery', ROLE_Q);
  ctx.check('t1 delivers role-title', asOnly(t1, ROLE), idsOf(t1));
  const path = memoryPath(ctx.vault, roleDef);
  const text = readFileSync(path, 'utf8')
    .replace(/^access_count:.*$/m, 'access_count: 41')
    .replace(/^last_accessed:.*$/m, 'last_accessed: 2031-01-01T00:00:00.000Z');
  writeFileSync(path, text);
  const t2 = await ctx.hook('t2 after frontmatter touch', ROLE_Q);
  silent(ctx, 't2', t2);
  const t3 = await ctx.hook('t3 repeat', ROLE_Q);
  silent(ctx, 't3', t3);
});

scenario('5-budget-omission', 'Omitted record is not recorded and arrives when the budget allows', async (ctx) => {
  const t1 = await ctx.hook('t1 one summary fits', TITLE_Q, { budget: TIGHTER });
  const first = idsOf(t1);
  ctx.check('t1 delivers exactly one of two matching records', first.length === 1 && ['role-title', 'title-history'].includes(first[0]), first);
  const other = ['role-title', 'title-history'].find((id) => !first.includes(id));
  const t2 = await ctx.hook('t2 normal budget', TITLE_Q);
  ctx.check('t2 delivers the previously omitted record', other && count(t2, other) === 1, idsOf(t2));
  ctx.check('t2 does not repeat the first record unmarked', first.every((id) => !entry(t2, id) || entry(t2, id).marker !== null), t2.delivered);
  const t3 = await ctx.hook('t3 repeat', TITLE_Q);
  silent(ctx, 't3', t3);
});

scenario('6-policy-withheld', 'Record changed to on_request is not injected and stays out', async (ctx) => {
  const t1 = await ctx.hook('t1 first delivery', ROLE_Q);
  ctx.check('t1 delivers role-title', asOnly(t1, ROLE), idsOf(t1));
  ctx.edit(roleDef, { ...EDITED, policy: 'on_request' });
  const t2 = await ctx.hook('t2 after policy change and edit', ROLE_Q);
  ctx.check('t2 does not inject the withheld record', count(t2, ROLE) === 0 && !t2.text.includes('Marrowdale'), t2.delivered);
  const t3 = await ctx.hook('t3 repeat', ROLE_Q);
  ctx.check('t3 does not inject the withheld record', count(t3, ROLE) === 0, t3.delivered);
  const t4 = await ctx.hook('t4 fresh session', ROLE_Q, { session: 's2' });
  ctx.check('t4 fresh session still withholds it', count(t4, ROLE) === 0, t4.delivered);
});

scenario('7-session-reset', 'Session reset resends everything', async (ctx) => {
  const t1 = await ctx.hook('t1 first delivery', ROLE_Q);
  ctx.check('t1 delivers role-title', asOnly(t1, ROLE), idsOf(t1));
  const t2 = await ctx.hook('t2 repeat', ROLE_Q);
  silent(ctx, 't2', t2);
  const reset = await run(['session-start'], { env: ctx.env, cwd: ctx.home, input: JSON.stringify({ session_id: 's1', source: 'clear' }) });
  ctx.check('session-start exits 0', reset.status === 0, reset.status);
  const t3 = await ctx.hook('t3 after reset', ROLE_Q);
  ctx.check('t3 resends role-title once', count(t3, ROLE) === 1 && entry(t3, ROLE)?.form === 'full', t3.delivered);
  ctx.check('t3 is a plain delivery, no replace marker', entry(t3, ROLE)?.marker === null, entry(t3, ROLE)?.line);
  const t4 = await ctx.hook('t4 repeat', ROLE_Q);
  silent(ctx, 't4', t4);
});

scenario('8-legacy-state', 'Old ID-only state file: each legacy id refreshed once, then silent', async (ctx) => {
  mkdirSync(ctx.sessionDir, { recursive: true });
  const legacy = ['role-title', 'title-history'];
  writeFileSync(ctx.statePath(), `${JSON.stringify({ memoryIds: legacy, updatedAt: new Date().toISOString() })}\n`);
  const t1 = await ctx.hook('t1 first turn on legacy state', TITLE_Q);
  ctx.check('t1 refreshes each legacy id exactly once', legacy.every((id) => count(t1, id) === 1) && idsOf(t1).length === legacy.length, idsOf(t1));
  const t2 = await ctx.hook('t2 repeat', TITLE_Q);
  silent(ctx, 't2', t2);
  const state = JSON.parse(readFileSync(ctx.statePath(), 'utf8'));
  ctx.check('state file stays valid JSON and keeps both ids', legacy.every((id) => idsInState(state).includes(id)), idsInState(state));
});

scenario('9-concurrent-hooks', 'Concurrent hooks on one session keep every delivered id', async (ctx) => {
  const ids = TOPICS.map((t) => `topic-${t}`);
  const hooks = await Promise.all(TOPICS.map((t) => {
    const input = JSON.stringify({ prompt: `${t} routine`, session_id: 'race' });
    return run(['context', '--hook'], { env: ctx.env, input, cwd: ctx.home }).then((result) => ({ result, ...parseHook(result) }));
  }));
  hooks.forEach((h, i) => ctx.turns.push(summarizeTurn(`concurrent ${TOPICS[i]}`, h, { query: `${TOPICS[i]} routine` })));
  const delivered = [...new Set(hooks.flatMap(idsOf))];
  ctx.check('every concurrent hook exits 0', hooks.every((h) => h.result.status === 0), hooks.map((h) => h.result.status));
  ctx.check('every hook delivered its own record', ids.every((id) => delivered.includes(id)), delivered);
  const statePath = ctx.statePath('race');
  let state;
  try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch (e) { ctx.check('state file is valid JSON', false, String(e.message)); }
  if (state) {
    ctx.check('state file is valid JSON', true);
    const recorded = idsInState(state);
    const lost = delivered.filter((id) => !recorded.includes(id));
    ctx.check('no delivered id missing from the final state file', lost.length === 0, { lost });
  }
  const files = listFiles(ctx.sessionDir);
  ctx.check('no leftover lock or temp file', files.length === 1 && files[0] === 'race.json', files);
  const again = [];
  for (const t of TOPICS) again.push(await ctx.hook(`repeat ${t}`, `${t} routine`, { session: 'race' }));
  ctx.check('a second pass sends nothing', again.every((t) => t.empty), again.flatMap(idsOf));
});

scenario('10-sensitive-sentinels', 'Sensitive sentinels never appear where they should not', async (ctx) => {
  const wide = 'job title health plan medical compensation base pay bonus employer on-call rotation';
  const outputs = [];
  const turn = async (label, query, opts) => { const t = await ctx.hook(label, query, opts); outputs.push(t); return t; };
  await turn('wide query', wide);
  await turn('wide repeat', wide);
  ctx.edit(roleDef, EDITED);
  await turn('wide after correction', wide);
  const tight = await turn('wide tight budget', wide, { budget: TIGHT, session: 's2' });
  await turn('wide after upgrade', wide, { session: 's2' });
  ctx.edit(roleDef, { ...EDITED, policy: 'on_request' });
  await turn('wide after policy change', wide, { session: 's2' });
  const leaked = outputs.flatMap((t) => disclosed(t.text, SENSITIVE));
  ctx.check('no sentinel string in any hook output', leaked.length === 0, leaked);
  const ids = outputs.flatMap(idsOf);
  ctx.check('on_request sentinel records never injected', !ids.includes('health-plan') && !ids.includes('comp-base'), ids);
  ctx.check('summary-only output holds no body-only detail', !tight.text.includes(roleDef.tail));
  const hits = [];
  for (const f of listFiles(ctx.sessionDir).map((n) => join(ctx.sessionDir, n)).concat(logFiles(ctx.home))) {
    const text = readFileSync(f, 'utf8');
    if (disclosed(text, SENSITIVE).length) hits.push(f.replace(ctx.home, '~'));
    for (const d of MEMORIES) if (d.tail && text.includes(d.tail)) hits.push(`${f.replace(ctx.home, '~')} (body text)`);
  }
  ctx.check('no sentinel or body text in state files, logs or metrics', hits.length === 0, hits);
});

async function runScenario(sc) {
  const ctx = makeCtx();
  try {
    await sc.fn(ctx);
    const failed = ctx.checks.filter((c) => !c.ok);
    return { name: sc.name, title: sc.title, status: failed.length ? 'fail' : 'pass', checks: ctx.checks, turns: ctx.turns };
  } catch (err) {
    return { name: sc.name, title: sc.title, status: 'fail', error: String(err?.stack ?? err), checks: ctx.checks, turns: ctx.turns };
  } finally {
    ctx.cleanup();
  }
}

export async function runAll({ only } = {}) {
  const results = [];
  for (const sc of SCENARIOS) if (!only || sc.name.includes(only)) results.push(await runScenario(sc));
  return {
    meta: { revision: buildRevision(), fixtureHash: FIXTURE_HASH, memoryCount: MEMORIES.length, node: process.version, ranAt: new Date().toISOString() },
    results,
  };
}

export function printReport(report, base) {
  for (const r of report.results) {
    const b = base?.results.find((x) => x.name === r.name);
    const delta = b ? `  [baseline ${b.status.toUpperCase()} > now ${r.status.toUpperCase()}]` : '';
    console.log(`${r.status === 'pass' ? 'PASS' : 'FAIL'}  ${r.name}: ${r.title}${delta}`);
    for (const t of r.turns) {
      const d = t.delivered.map((x) => `${x.id}:${x.form}${x.marker ? `:${x.marker}` : ''}`).join(', ') || 'nothing';
      console.log(`        ${t.label}: ${d} (${t.bytes} bytes)`);
    }
    for (const c of r.checks) if (!c.ok) console.log(`        FAILED: ${c.name}${c.detail !== undefined ? ` ${JSON.stringify(c.detail)}` : ''}`);
    if (r.error) console.log(`        error: ${r.error.split('\n')[0]}`);
  }
  const n = (s) => report.results.filter((r) => r.status === s).length;
  console.log(`\n${n('pass')} passed, ${n('fail')} failed. rev ${report.meta.revision}, fixtures ${report.meta.fixtureHash}`);
  if (base) {
    const bytes = (rep) => rep.results.reduce((s, r) => s + r.turns.reduce((a, t) => a + t.bytes, 0), 0);
    console.log(`delta vs baseline (rev ${base.meta.revision}): injected bytes ${bytes(base)} > ${bytes(report)}`);
    if (base.meta.fixtureHash !== report.meta.fixtureHash) console.log('WARNING: fixture sets differ, deltas are not comparable.');
  }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
  if (!existsSync(join(ROOT, 'dist', 'index.js'))) {
    console.error('dist/index.js missing. Run `pnpm build` first.');
    process.exit(2);
  }
  const report = await runAll({ only: arg('--only') });
  const out = arg('--out') ?? join(tmpdir(), 'nexus-n5-report.json');
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  const baselinePath = arg('--compare') ?? join(ROOT, 'scripts', 'n5-harness', 'baseline.json');
  printReport(report, existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : undefined);
  console.log(`report: ${out}`);
  process.exit(!process.argv.includes('--no-fail') && report.results.some((r) => r.status === 'fail') ? 1 : 0);
}
