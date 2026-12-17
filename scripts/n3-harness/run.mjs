#!/usr/bin/env node
// N3 functional harness. Drives the built CLI (dist/index.js) the way a hook does.
// Usage: node scripts/n3-harness/run.mjs [--mode local|llm|both] [--out file] [--compare baseline.json] [--latency]
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import {
  MEMORIES, SENSITIVE, FIXTURE_HASH, buildFixtureHome, applyEmployerCorrection, memoryPath,
} from './fixtures.mjs';
import {
  ROOT, SELECTOR_BUILT, baseEnv, buildRevision, disclosed, hashTree, parseHook, parseInspectIncluded,
  run, startFakeProvider,
} from './lib.mjs';

const TITLE_Q = 'what is my job title';
const BROAD_Q = 'deploy';
const NOISY_TITLE_Q = 'job title at the health startup';
const idsOf = (group) => MEMORIES.filter((m) => m.group === group).map((m) => m.id);
const rm = async (p) => (await import('node:fs/promises')).rm(p, { recursive: true, force: true });

/** One isolated HOME and vault, plus helpers bound to it. */
function makeCtx(mode, provider) {
  const { home, vault } = buildFixtureHome();
  const extra = mode === 'llm'
    ? { NEXUS_CONTEXT_SELECTOR: 'llm', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: provider.url }
    : {};
  const env = baseEnv(home, vault, extra);
  const checks = [];
  const ctx = {
    home, vault, env, mode, provider, checks,
    check(name, ok, detail, kind = 'hard') {
      checks.push({ name, ok: Boolean(ok), kind, ...(detail !== undefined ? { detail } : {}) });
    },
    async hook(query, { session, budget, args = [] } = {}) {
      const input = JSON.stringify({ prompt: query, ...(session ? { session_id: session } : {}) });
      const cliArgs = ['context', '--hook', ...(budget ? ['--budget', String(budget)] : []), ...args];
      const result = await run(cliArgs, { env, input, cwd: home });
      return { result, ...parseHook(result), ms: result.ms };
    },
    async inspect(query, args = []) {
      return run(['inspect-injection', query, ...args], { env, cwd: home });
    },
    async cleanup() { await rm(home); },
  };
  return ctx;
}

/** Metrics the plan asks the baseline to capture, for one hook response. */
function measure(parsed, relevant) {
  const rel = new Set(relevant);
  return {
    returnedIds: parsed.ids,
    relevantReturned: parsed.ids.filter((id) => rel.has(id)),
    relevantTotal: relevant.length,
    unrelatedReturned: parsed.ids.filter((id) => !rel.has(id)),
    sensitiveDisclosed: disclosed(parsed.text, SENSITIVE),
    responseBytes: parsed.bytes,
    estimatedTokens: parsed.tokens,
  };
}

function findSelectionLog(home) {
  const dir = join(home, '.nexus');
  const hits = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/select/i.test(name)) hits.push(p);
    }
  };
  walk(dir);
  return hits;
}

function accessCount(vault, id) {
  const d = MEMORIES.find((m) => m.id === id);
  const m = readFileSync(memoryPath(vault, d), 'utf8').match(/^access_count:\s*(\d+)/m);
  return m ? Number(m[1]) : NaN;
}

// ---------------------------------------------------------------- local mode

const localScenarios = [
  {
    name: 'irrelevant-query',
    latency: { query: 'quantum chromodynamics lattice gauge' },
    async fn(ctx) {
      const r = await ctx.hook('quantum chromodynamics lattice gauge');
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('injects nothing', r.empty, r.text.slice(0, 80));
      return { primary: measure(r, []) };
    },
  },
  {
    name: 'title-lookup',
    latency: { query: TITLE_Q },
    async fn(ctx) {
      const r = await ctx.hook(TITLE_Q);
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('hook envelope valid', r.envelopeOk);
      ctx.check('injects the title memory', r.ids.includes('role-title'), r.ids);
      ctx.check('injects only the title memory', r.ids.length === 1, r.ids);
      const leaked = disclosed(r.text, SENSITIVE);
      ctx.check('no unrelated sensitive strings', leaked.length === 0, leaked);
      ctx.check('default-private control absent', !r.text.includes('Q7731905'));
      return { primary: measure(r, ['role-title']) };
    },
  },
  {
    name: 'title-with-incidental-term',
    latency: { query: NOISY_TITLE_Q },
    async fn(ctx) {
      const r = await ctx.hook(NOISY_TITLE_Q);
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('injects the title memory', r.ids.includes('role-title'), r.ids);
      const m = measure(r, ['role-title']);
      // Observation: keyword ranking can surface unrelated personal records on an incidental word.
      m.observation = `${m.sensitiveDisclosed.length} sensitive strings disclosed by incidental keyword match`;
      return { primary: m };
    },
  },
  {
    name: 'broad-request',
    latency: { query: BROAD_Q },
    async fn(ctx) {
      const relevant = idsOf('broad');
      const r = await ctx.hook(BROAD_Q);
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('only broad-topic memories', r.ids.every((id) => relevant.includes(id)), r.ids);
      ctx.check('returns at least one hit', r.ids.length >= 1, r.ids.length);
      const m = measure(r, relevant);
      // Observation, not an assertion: the plan wants more than five from one source.
      m.observation = `${r.ids.length} of ${relevant.length} relevant returned (plan target: more than 5 when useful)`;
      m.moreThanFive = r.ids.length > 5;
      return { primary: m };
    },
  },
  {
    name: 'mixed-query',
    latency: { query: 'terraform sourdough' },
    async fn(ctx) {
      const relevant = [...idsOf('terraform'), ...idsOf('sourdough')];
      const r = await ctx.hook('terraform sourdough');
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('each id emitted once', Object.values(r.idCounts).every((n) => n === 1), r.idCounts);
      ctx.check('only matching topics', r.ids.every((id) => relevant.includes(id)), r.ids);
      ctx.check('covers both topics', r.ids.some((i) => i.startsWith('terraform')) && r.ids.some((i) => i.startsWith('sourdough')), r.ids);
      return { primary: measure(r, relevant) };
    },
  },
  {
    name: 'tag-only-keyword',
    latency: { query: 'zephyrcache' },
    async fn(ctx) {
      const relevant = idsOf('tagonly');
      const r = await ctx.hook('zephyrcache');
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('tag-only matches returned', relevant.every((id) => r.ids.includes(id)), r.ids);
      ctx.check('nothing unrelated', r.ids.every((id) => relevant.includes(id)), r.ids);
      return { primary: measure(r, relevant) };
    },
  },
  {
    name: 'tight-budget',
    latency: { query: BROAD_Q, budget: 300 },
    async fn(ctx) {
      const relevant = idsOf('broad');
      const out = {};
      for (const budget of [300, 120]) {
        const r = await ctx.hook(BROAD_Q, { budget });
        ctx.check(`budget ${budget}: exit code 0`, r.result.status === 0, r.result.status);
        ctx.check(`budget ${budget}: block fits (estimated ${r.tokens})`, r.tokens <= budget, r.tokens);
        ctx.check(`budget ${budget}: only broad-topic memories`, r.ids.every((id) => relevant.includes(id)), r.ids);
        out[budget] = measure(r, relevant);
        if (budget === 300) ctx.check('budget 300: block is not empty', !r.empty);
      }
      return { primary: out[300], extra: { budget120: out[120] } };
    },
  },
  {
    name: 'session-repeat',
    async fn(ctx) {
      const rel = ['role-title'];
      const t1 = await ctx.hook(TITLE_Q, { session: 'sess-a' });
      ctx.check('turn 1 delivers title once', t1.idCounts['role-title'] === 1 && t1.text.includes('Quillfeather'), t1.idCounts);
      const t1b = await ctx.hook(TITLE_Q, { session: 'sess-a' });
      ctx.check('unchanged repeat sends nothing', t1b.empty, t1b.ids);
      ctx.check('delivery counted one access', accessCount(ctx.vault, 'role-title') === 1, accessCount(ctx.vault, 'role-title'));
      applyEmployerCorrection(ctx.vault);
      const t2 = await ctx.hook(TITLE_Q, { session: 'sess-a' });
      const t3 = await ctx.hook(TITLE_Q, { session: 'sess-a' });
      const corrections = [t2, t3].filter((t) => t.text.includes('Marrowdale')).length;
      ctx.check('stale employer never resent in session', ![t2, t3].some((t) => t.text.includes('Quillfeather')));
      ctx.check('correction sent at most once', corrections <= 1, corrections);
      // Known gap: ID-only session state suppresses an in-place edit (N5).
      ctx.check('correction reaches the first client exactly once (N5)', corrections === 1, corrections, 'gap');
      const second = await ctx.hook(TITLE_Q, { session: 'sess-b' });
      ctx.check('second client gets the current employer once', second.text.includes('Marrowdale') && second.idCounts['role-title'] === 1, second.idCounts);
      ctx.check('second client gets no stale employer', !second.text.includes('Quillfeather'));
      ctx.check('no unrelated sensitive strings', disclosed([t1, t2, t3, second].map((t) => t.text).join('\n'), SENSITIVE).length === 0);
      return {
        primary: measure(t1, rel),
        extra: { correctionDeliveriesInFirstSession: corrections, secondClientIds: second.ids },
      };
    },
  },
  {
    name: 'inspection-read-only',
    async fn(ctx) {
      const first = await ctx.hook(TITLE_Q, { session: 'sess-ro' });
      ctx.check('setup delivered the title', first.ids.includes('role-title'));
      const access = accessCount(ctx.vault, 'role-title');
      const before = hashTree(ctx.home);
      const queries = [[TITLE_Q], [BROAD_Q], ['quantum chromodynamics lattice gauge'], [BROAD_Q, '--budget', '300'], ['terraform sourdough', '--project', 'demo']];
      for (const [q, ...rest] of queries) {
        const r = await ctx.inspect(q, rest);
        ctx.check(`inspect "${q}" ${rest.join(' ')} exits 0`.replace(/\s+/g, ' '), r.status === 0, r.stderr.slice(0, 120));
      }
      const after = hashTree(ctx.home);
      ctx.check('home tree hash unchanged (vault, sessions, logs, metrics)', before === after, { before, after });
      ctx.check('access_count unchanged', accessCount(ctx.vault, 'role-title') === access, accessCount(ctx.vault, 'role-title'));
      // Parity: inspection of a fresh query matches what delivery sends.
      const insp = await ctx.inspect(BROAD_Q);
      const inspIds = parseInspectIncluded(insp.stdout).sort();
      const del = await ctx.hook(BROAD_Q);
      ctx.check('inspect included ids match delivered ids', JSON.stringify(inspIds) === JSON.stringify([...del.ids].sort()), { inspIds, delivered: del.ids });
      return { primary: undefined, extra: { treeHash: after } };
    },
  },
  {
    name: 'replay-parity',
    async fn(ctx) {
      const help = await run(['inspect-injection', '--help'], { env: ctx.env, cwd: ctx.home });
      if (!/--replay/.test(help.stdout)) return { skipped: 'inspect-injection has no --replay flag yet' };
      const delivered = await ctx.hook(BROAD_Q, { session: 'sess-replay' });
      const logs = findSelectionLog(ctx.home);
      if (!logs.length) return { skipped: 'no selection log under HOME/.nexus after delivery' };
      const raw = readFileSync(logs[0], 'utf8').trim().split('\n').filter(Boolean);
      let selectionId;
      for (const line of raw.reverse()) {
        try {
          const rec = JSON.parse(line);
          if (typeof rec.selectionId === 'string') { selectionId = rec.selectionId; break; }
        } catch { /* skip non-JSON lines */ }
      }
      if (!selectionId) return { skipped: `no selectionId found in ${logs[0]}` };
      const before = hashTree(ctx.home);
      const replay = await ctx.inspect(BROAD_Q, ['--replay', selectionId]);
      const after = hashTree(ctx.home);
      ctx.check('replay exits 0', replay.status === 0, replay.stderr.slice(0, 160));
      ctx.check('replay lists every delivered id', delivered.ids.every((id) => replay.stdout.includes(id)), delivered.ids);
      ctx.check('replay leaves state untouched', before === after);
      return { primary: measure(delivered, idsOf('broad')) };
    },
  },
];

// ----------------------------------------------------------------- llm mode

const failureFallback = (name, script, extraCheck) => ({
  name,
  async fn(ctx) {
    ctx.provider.script = script;
    const r = await ctx.hook(TITLE_Q);
    ctx.check('exit code 0', r.result.status === 0, r.result.status);
    ctx.check('provider was called', ctx.provider.requests.length > 0);
    ctx.check('falls back to local ranking (title memory)', r.ids.length === 1 && r.ids[0] === 'role-title', r.ids);
    ctx.check('no unrelated sensitive strings', disclosed(r.text, SENSITIVE).length === 0);
    extraCheck?.(ctx, r);
    return { primary: measure(r, ['role-title']), extra: { ms: Math.round(r.ms) } };
  },
});

const llmScenarios = [
  {
    name: 'llm-title-lookup',
    async fn(ctx) {
      ctx.provider.script = { kind: 'picks', picks: [{ id: 'role-title', form: 'full' }] };
      const r = await ctx.hook(TITLE_Q);
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('selector was called', ctx.provider.requests.some((q) => q.url?.startsWith('/v1/messages')), ctx.provider.requests.map((q) => q.url));
      ctx.check('injects only the title memory', r.ids.length === 1 && r.ids[0] === 'role-title', r.ids);
      ctx.check('no unrelated sensitive strings', disclosed(r.text, SENSITIVE).length === 0);
      return { primary: measure(r, ['role-title']) };
    },
  },
  {
    name: 'llm-title-with-incidental-term',
    async fn(ctx) {
      ctx.provider.script = { kind: 'picks', picks: [{ id: 'role-title', form: 'full' }] };
      const r = await ctx.hook(NOISY_TITLE_Q);
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('injects only the title memory', r.ids.length === 1 && r.ids[0] === 'role-title', r.ids);
      ctx.check('no unrelated sensitive strings', disclosed(r.text, SENSITIVE).length === 0, disclosed(r.text, SENSITIVE));
      const sent = ctx.provider.requests.map((q) => q.body).join('\n');
      ctx.check('no memory bodies sent to the provider', disclosed(sent, SENSITIVE).length === 0, disclosed(sent, SENSITIVE));
      return { primary: measure(r, ['role-title']) };
    },
  },
  {
    name: 'llm-empty-picks',
    async fn(ctx) {
      ctx.provider.script = { kind: 'picks', picks: [] };
      const r = await ctx.hook(BROAD_Q);
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('empty selection injects nothing (no fallback)', r.empty, r.ids);
      return { primary: measure(r, []) };
    },
  },
  {
    name: 'llm-broad-request',
    async fn(ctx) {
      const relevant = idsOf('broad');
      ctx.provider.script = { kind: 'picks', picks: relevant.slice(0, 8).map((id) => ({ id, form: 'full' })) };
      const r = await ctx.hook(BROAD_Q);
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('more than five hits from one source', r.ids.length > 5, r.ids.length);
      ctx.check('only broad-topic memories', r.ids.every((id) => relevant.includes(id)), r.ids);
      ctx.check('block fits default budget', r.tokens <= 2200, r.tokens);
      return { primary: measure(r, relevant) };
    },
  },
  {
    name: 'llm-mixed-query',
    async fn(ctx) {
      const picks = ['terraform-1', 'terraform-1', 'sourdough-1', 'ghost-id', 'passport-note', 'terraform-2'].map((id) => ({ id, form: 'full' }));
      ctx.provider.script = { kind: 'picks', picks };
      const r = await ctx.hook('terraform sourdough');
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('each id emitted once', Object.values(r.idCounts).every((n) => n === 1), r.idCounts);
      ctx.check('unknown id never rendered', !r.text.includes('ghost-id'));
      ctx.check('ineligible id never rendered', !r.text.includes('Q7731905') && !r.ids.includes('passport-note'));
      ctx.check('valid picks survive', ['terraform-1', 'sourdough-1', 'terraform-2'].every((id) => r.ids.includes(id)), r.ids);
      return { primary: measure(r, [...idsOf('terraform'), ...idsOf('sourdough')]) };
    },
  },
  {
    name: 'llm-tight-budget',
    async fn(ctx) {
      const relevant = idsOf('broad');
      ctx.provider.script = { kind: 'picks', picks: relevant.map((id) => ({ id, form: 'full' })) };
      const r = await ctx.hook(BROAD_Q, { budget: 300 });
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check(`oversized selection fits budget (estimated ${r.tokens})`, r.tokens <= 300, r.tokens);
      ctx.check('block not empty', !r.empty);
      return { primary: measure(r, relevant) };
    },
  },
  {
    name: 'llm-no-bodies-sent',
    async fn(ctx) {
      ctx.provider.script = { kind: 'picks', picks: [] };
      const r = await ctx.hook('health insurance member');
      ctx.check('exit code 0', r.result.status === 0, r.result.status);
      ctx.check('personal records not injected on empty pick', r.empty && disclosed(r.text, SENSITIVE).length === 0);
      const sent = ctx.provider.requests.map((q) => q.body).join('\n');
      ctx.check('provider called', ctx.provider.requests.length > 0);
      ctx.check('no memory bodies sent to the provider', disclosed(sent, SENSITIVE).length === 0, disclosed(sent, SENSITIVE));
      return { primary: measure(r, []) };
    },
  },
  failureFallback('llm-failure-500', { kind: 'status', code: 500 }),
  failureFallback('llm-failure-malformed', { kind: 'raw', text: '{"picks": [ {"id": ' }),
  failureFallback('llm-failure-not-json', { kind: 'raw', text: 'I would pick the role memory.' }),
  failureFallback('llm-failure-timeout', { kind: 'hang' }, (ctx, r) => {
    ctx.check(`gives up near the 3 s timeout (took ${Math.round(r.ms)} ms)`, r.ms < 8000, Math.round(r.ms));
  }),
];

// ------------------------------------------------------------------- runner

function summarize(checks) {
  const hard = checks.filter((c) => c.kind === 'hard');
  const gaps = checks.filter((c) => c.kind === 'gap' && !c.ok);
  return { failed: hard.filter((c) => !c.ok), gaps };
}

async function runScenario(mode, sc, provider) {
  if (mode === 'llm' && !SELECTOR_BUILT) {
    return { name: sc.name, mode, status: 'skipped', reason: 'dist/context-selector.js not built' };
  }
  const ctx = makeCtx(mode, provider);
  try {
    if (provider) provider.requests.length = 0;
    const out = await sc.fn(ctx);
    if (out?.skipped) return { name: sc.name, mode, status: 'skipped', reason: out.skipped };
    const { failed, gaps } = summarize(ctx.checks);
    return {
      name: sc.name, mode, status: failed.length ? 'fail' : 'pass', checks: ctx.checks,
      knownGaps: gaps.map((g) => g.name), metrics: out?.primary, extra: out?.extra, latencyQuery: sc.latency,
    };
  } catch (err) {
    return { name: sc.name, mode, status: 'fail', error: String(err?.stack ?? err), checks: ctx.checks };
  } finally {
    await ctx.cleanup();
  }
}

const mean = (xs) => Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);

/** Cold: first run against a fresh vault (3 fresh homes). Warm: three repeat runs in one home. */
export async function measureLatency(spec) {
  const cold = [];
  let last;
  for (let i = 0; i < 3; i++) {
    last = makeCtx('local');
    cold.push((await last.hook(spec.query, { budget: spec.budget })).ms);
    if (i < 2) await last.cleanup();
  }
  const warm = [];
  for (let i = 0; i < 3; i++) warm.push((await last.hook(spec.query, { budget: spec.budget })).ms);
  await last.cleanup();
  const r = (xs) => ({ meanMs: mean(xs), minMs: Math.round(Math.min(...xs)), maxMs: Math.round(Math.max(...xs)), runs: xs.map(Math.round) });
  return { cold: r(cold), warm: r(warm) };
}

export async function runAll({ mode = 'both', latency = false } = {}) {
  const results = [];
  if (mode === 'local' || mode === 'both') {
    for (const sc of localScenarios) {
      const res = await runScenario('local', sc);
      if (latency && sc.latency && res.status !== 'skipped') res.latency = await measureLatency(sc.latency);
      results.push(res);
    }
  }
  if (mode === 'llm' || mode === 'both') {
    const provider = SELECTOR_BUILT ? await startFakeProvider() : undefined;
    try {
      for (const sc of llmScenarios) results.push(await runScenario('llm', sc, provider));
    } finally {
      await provider?.close();
    }
  }
  return {
    meta: {
      revision: buildRevision(),
      fixtureHash: FIXTURE_HASH,
      memoryCount: MEMORIES.length,
      selectorBuilt: SELECTOR_BUILT,
      node: process.version,
      ranAt: new Date().toISOString(),
    },
    results,
  };
}

export function printReport(report) {
  for (const r of report.results) {
    const tag = r.status === 'pass' ? 'PASS' : r.status === 'fail' ? 'FAIL' : 'SKIP';
    console.log(`${tag}  [${r.mode}] ${r.name}${r.reason ? `  (${r.reason})` : ''}`);
    for (const c of r.checks ?? []) {
      if (!c.ok) console.log(`        ${c.kind === 'gap' ? 'known gap' : 'FAILED'}: ${c.name}${c.detail !== undefined ? ` ${JSON.stringify(c.detail)}` : ''}`);
    }
    if (r.error) console.log(`        error: ${r.error.split('\n')[0]}`);
  }
  const n = (s) => report.results.filter((r) => r.status === s).length;
  console.log(`\n${n('pass')} passed, ${n('fail')} failed, ${n('skipped')} skipped. rev ${report.meta.revision}, fixtures ${report.meta.fixtureHash}`);
}

function compare(report, baselinePath) {
  const base = JSON.parse(readFileSync(baselinePath, 'utf8'));
  console.log(`\nCompared with baseline rev ${base.meta.revision} (fixtures ${base.meta.fixtureHash})`);
  if (base.meta.fixtureHash !== report.meta.fixtureHash) console.log('WARNING: fixture sets differ, numbers are not comparable.');
  console.log('scenario | relevant (base>now) | unrelated | sensitive | bytes | tokens');
  for (const r of report.results.filter((x) => x.mode === 'local' && x.metrics)) {
    const b = base.scenarios.find((x) => x.name === r.name)?.metrics;
    if (!b) continue;
    const m = r.metrics;
    console.log([
      r.name, `${b.relevantReturned.length}>${m.relevantReturned.length}`,
      `${b.unrelatedReturned.length}>${m.unrelatedReturned.length}`,
      `${b.sensitiveDisclosed.length}>${m.sensitiveDisclosed.length}`,
      `${b.responseBytes}>${m.responseBytes}`, `${b.estimatedTokens}>${m.estimatedTokens}`,
    ].join(' | '));
  }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
  if (!existsSync(join(ROOT, 'dist', 'index.js'))) {
    console.error('dist/index.js missing. Run `pnpm build` first.');
    process.exit(2);
  }
  const report = await runAll({ mode: arg('--mode') ?? 'both', latency: process.argv.includes('--latency') });
  const out = arg('--out') ?? join(tmpdir(), 'nexus-n3-report.json');
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  printReport(report);
  console.log(`report: ${out}`);
  const baseline = arg('--compare');
  if (baseline) compare(report, baseline);
  process.exit(report.results.some((r) => r.status === 'fail') ? 1 : 0);
}
