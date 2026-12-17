#!/usr/bin/env node
// N4 functional harness. Drives the built CLI and the MCP server (stdio) in a throwaway HOME.
// Usage: node scripts/n4-harness/run.mjs [--out file] [--compare baseline.json] [--only name]
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MEMORIES, NEVER_IDS, FIXTURE_HASH, buildFixtureHome, memoryPath } from './fixtures.mjs';
import {
  MIGRATION_PROVENANCE, baseEnv, buildRevision, disclosed, filePolicy, hashMemories, idsIn, logFiles,
  migration, migrationBuilt, openMcp, policyRetired, run,
} from './lib.mjs';

export const QUERIES = {
  title: 'what is my job title',
  benefits: 'compare HMO and PPO medical benefits',
  personalSave: 'My daughter Wrenna plays the cello in the school orchestra.',
  personalRecall: 'cello orchestra',
  personalSimilar: 'daughter plays cello',
};
const byId = new Map(MEMORIES.map((m) => [m.id, m]));
const path = (vault, d) => memoryPath(vault, d);

class Skip extends Error {}
const skip = (reason) => { throw new Skip(reason); };

/** One isolated HOME and vault. The embedding index is built with the deterministic stub. */
export async function makeCtx({ index = true } = {}) {
  const { home, vault } = buildFixtureHome();
  const env = baseEnv(home, vault);
  const checks = [];
  const logs = [];
  const ctx = {
    home, vault, env, checks, logs,
    check(name, ok, detail, kind = 'hard') {
      checks.push({ name, ok: Boolean(ok), kind, ...(detail !== undefined ? { detail } : {}) });
    },
    async cli(args, opts = {}) {
      const res = await run(args, { env, cwd: home, ...opts });
      logs.push({ what: `cli ${args.slice(0, 2).join(' ')}`, text: res.stderr });
      return res;
    },
    async reindex() {
      rmSync(join(vault, '_lancedb'), { recursive: true, force: true });
      return ctx.cli(['index', '--force']);
    },
    async mcp() {
      const m = await openMcp(env, home);
      ctx.mcpHandles = [...(ctx.mcpHandles ?? []), m];
      return m;
    },
    async cleanup() {
      for (const m of ctx.mcpHandles ?? []) {
        logs.push({ what: 'mcp stderr', text: m.stderr() });
        await m.close().catch(() => {});
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
  if (index) await ctx.reindex();
  return ctx;
}

const describe = (r) => ({
  ids: idsIn(r.text), bytes: r.bytes, tokens: r.tokens, isError: r.isError, sensitiveDisclosed: disclosed(r.text),
});

/** Measurements the plan asks for, over today's tool surface (no new arguments). Used by the baseline. */
export async function measureAll(ctx) {
  const m = await ctx.mcp();
  const out = { title: {}, benefits: {}, personal: {}, legacyNever: {} };
  const call = async (name, args) => describe(await m.call(name, args));

  out.title.search_memories = await call('search_memories', { query: QUERIES.title });
  out.title.similar_memories = await call('similar_memories', { query: QUERIES.title });
  out.title.get_memory = await call('get_memory', { id: 'role-title' });

  out.benefits.search_memories = await call('search_memories', { query: QUERIES.benefits });
  out.benefits.similar_memories = await call('similar_memories', { query: QUERIES.benefits });
  out.benefits.get_memory = {
    'benefits-hmo': await call('get_memory', { id: 'benefits-hmo' }),
    'benefits-ppo': await call('get_memory', { id: 'benefits-ppo' }),
  };

  const saved = await m.call('save_memory', { content: QUERIES.personalSave, type: 'context', sensitivity: 'personal', tags: ['family'] });
  const savedId = saved.text.match(/^Saved memory:\s*(\S+)/m)?.[1];
  out.personal.save_memory = { isError: saved.isError, savedId: savedId ? 'SAVED' : null, bytes: saved.bytes, tokens: saved.tokens };
  // The saved id is a fresh UUID each run; report it as SAVED so baselines compare cleanly.
  const fresh = (r) => ({ ...describe(r), ids: idsIn(r.text, savedId ? [savedId] : []).map((id) => (id === savedId ? 'SAVED' : id)) });
  out.personal.search_memories = fresh(await m.call('search_memories', { query: QUERIES.personalRecall }));
  out.personal.similar_memories = fresh(await m.call('similar_memories', { query: QUERIES.personalSimilar }));
  out.personal.get_memory = savedId ? fresh(await m.call('get_memory', { id: savedId })) : null;

  for (const id of NEVER_IDS) out.legacyNever[id] = await call('get_memory', { id });
  return out;
}

const SCENARIOS = [];
const scenario = (name, fn) => SCENARIOS.push({ name, fn });

scenario('personal-save-recall', async (ctx) => {
  const m = await ctx.mcp();
  const saved = await m.call('save_memory', { content: QUERIES.personalSave, type: 'context', sensitivity: 'personal', tags: ['family'] });
  const id = saved.text.match(/^Saved memory:\s*(\S+)/m)?.[1];
  ctx.check('save succeeds in one call', !saved.isError && id, saved.text.slice(0, 200));
  ctx.check('no confirmation step requested', !/confirm|approve|are you sure|permission/i.test(saved.text));
  const wanted = (r) => id && r.text.includes(id);
  const content = m.tool('search_memories')?.inputSchema?.properties?.include_content ? { include_content: true } : {};
  const s = await m.call('search_memories', { query: QUERIES.personalRecall, ...content });
  ctx.check('search_memories recalls the fact', !s.isError && wanted(s));
  const sim = await m.call('similar_memories', { query: QUERIES.personalSimilar, ...content });
  ctx.check('similar_memories recalls the fact', !sim.isError && wanted(sim));
  const g = id ? await m.call('get_memory', { id }) : { text: '', isError: true };
  ctx.check('get_memory returns the body', !g.isError && g.text.includes('cello'));
  ctx.check('saved fact is on_request, not never', /Injection:\s*on_request/.test(saved.text), saved.text.match(/Injection:.*/)?.[0]);
  return { savedBytes: saved.bytes };
});

scenario('title-lookup-compact', async (ctx) => {
  const m = await ctx.mcp();
  if (!m.tool('search_memories')?.inputSchema?.properties?.include_content) skip('compact retrieval (WP-C, include_content) not built');
  for (const tool of ['search_memories', 'similar_memories']) {
    const r = describe(await m.call(tool, { query: QUERIES.title }));
    ctx.check(`${tool}: role summary present`, r.ids.includes('role-title'), r.ids);
    ctx.check(`${tool}: no healthcare or compensation sentinel`, r.sensitiveDisclosed.length === 0, r.sensitiveDisclosed);
    const text = (await m.call(tool, { query: QUERIES.title })).text;
    ctx.check(`${tool}: role body not delivered by default`, !text.includes('platform team'));
    ctx.check(`${tool}: summary text present`, text.includes('Quillfeather Robotics'));
  }
  const g = await m.call('get_memory', { id: 'role-title' });
  ctx.check('get_memory still returns the body', g.text.includes('platform team'));
});

scenario('include-content-restores-bodies', async (ctx) => {
  const m = await ctx.mcp();
  if (!m.tool('search_memories')?.inputSchema?.properties?.include_content) skip('compact retrieval (WP-C, include_content) not built');
  ctx.check('similar_memories also accepts include_content', Boolean(m.tool('similar_memories')?.inputSchema?.properties?.include_content));
  for (const tool of ['search_memories', 'similar_memories']) {
    const compact = await m.call(tool, { query: QUERIES.title });
    const full = await m.call(tool, { query: QUERIES.title, include_content: true });
    ctx.check(`${tool}: body present with include_content=true`, full.text.includes('platform team'));
    ctx.check(`${tool}: full response larger than compact`, full.bytes > compact.bytes, { compact: compact.bytes, full: full.bytes });
    const off = await m.call(tool, { query: QUERIES.title, include_content: false });
    ctx.check(`${tool}: include_content=false equals default`, off.text === compact.text);
  }
});

scenario('benefits-comparison', async (ctx) => {
  const m = await ctx.mcp();
  if (!m.tool('search_memories')?.inputSchema?.properties?.include_content) skip('compact retrieval (WP-C, include_content) not built');
  const s = await m.call('search_memories', { query: QUERIES.benefits });
  const ids = idsIn(s.text);
  ctx.check('both medical plans listed', ids.includes('benefits-hmo') && ids.includes('benefits-ppo'), ids);
  ctx.check('compact listing carries no plan bodies', !/premium 142|premium 310/.test(s.text));
  ctx.check('no sensitive string in listing', disclosed(s.text).length === 0, disclosed(s.text));
  let total = s.bytes;
  const gets = {};
  for (const id of ['benefits-hmo', 'benefits-ppo']) {
    const g = await m.call('get_memory', { id });
    total += g.bytes;
    gets[id] = g.bytes;
    ctx.check(`get_memory ${id} returns needed facts`, !g.isError && g.text.includes(byId.get(id).needed[0]));
  }
  const full = await m.call('search_memories', { query: QUERIES.benefits, include_content: true });
  return { compactPlusGetsBytes: total, fullSearchBytes: full.bytes, gets };
});

scenario('legacy-never-read', async (ctx) => {
  const m = await ctx.mcp();
  const before = hashMemories(ctx.vault);
  const retired = policyRetired();
  for (const id of NEVER_IDS) {
    const g = await m.call('get_memory', { id });
    if (retired) {
      ctx.check(`${id}: legacy never reads as on_request`, !g.isError && g.text.includes(byId.get(id).body.slice(0, 20)));
    } else {
      ctx.check(`${id}: hidden from agents (pre-N4 behavior)`, g.isError, undefined, 'soft');
    }
  }
  ctx.check('reads never rewrite the files', hashMemories(ctx.vault) === before);
  return { mode: retired ? 'post-N4' : 'pre-N4' };
});

scenario('migration-preview', async (ctx) => {
  if (!migrationBuilt()) skip('policy-migration audit action (WP-B) not built');
  const before = hashMemories(ctx.vault);
  const p = await migration.preview(ctx);
  ctx.check('preview exits 0', p.res.status === 0, p.res.stderr.slice(0, 300));
  ctx.check('one policy-migration action per never record', p.actions.length === NEVER_IDS.length, { got: p.actions.length, want: NEVER_IDS.length });
  ctx.check('preview output carries no bodies or sentinels', disclosed(p.res.stdout + p.res.stderr).length === 0, disclosed(p.res.stdout + p.res.stderr));
  ctx.check('preview mentions restricted records', /restricted/i.test(p.res.stdout), undefined, 'soft');
  ctx.check('preview changes no memory file', hashMemories(ctx.vault) === before);
  ctx.check('actions require review', p.actions.every((a) => a.requires_review !== false && a.decision !== 'approved'), undefined, 'soft');
});

async function migrate(ctx) {
  const p = await migration.preview(ctx);
  const a = await migration.approveAndApply(ctx, p.planPath, p.actionIds);
  return { p, a };
}

scenario('migration-apply', async (ctx) => {
  if (!migrationBuilt()) skip('policy-migration audit action (WP-B) not built');
  const { p, a } = await migrate(ctx);
  ctx.check('apply exits 0', a.res.status === 0, a.res.stderr.slice(0, 300));
  for (const id of NEVER_IDS) {
    ctx.check(`${id}: file now on_request`, filePolicy(ctx.vault, byId.get(id), path) === 'on_request', filePolicy(ctx.vault, byId.get(id), path));
  }
  const untouched = MEMORIES.filter((d) => d.policy !== 'never');
  ctx.check('other records keep their policy', untouched.every((d) => filePolicy(ctx.vault, d, path) === d.policy));
  const sens = NEVER_IDS.every((id) => new RegExp(`^sensitivity:\\s*${byId.get(id).sensitivity}$`, 'm').test(readFileSync(path(ctx.vault, byId.get(id)), 'utf8')));
  ctx.check('sensitivity unchanged by migration', sens);
  const events = ['events.jsonl', 'maintenance.jsonl'].map((f) => join(ctx.vault, '_provenance', f)).filter(existsSync).map((f) => readFileSync(f, 'utf8')).join('\n');
  ctx.check(`provenance records ${MIGRATION_PROVENANCE}`, events.includes(MIGRATION_PROVENANCE));
  const m = await ctx.mcp();
  const g = await m.call('get_memory', { id: 'comp-base' });
  ctx.check('migrated record readable on request', !g.isError && g.text.includes('187500'));
  await ctx.reindex();
  const m2 = await ctx.mcp();
  const sim = await m2.call('similar_memories', { query: 'base pay job title', limit: 25 });
  ctx.check('migrated records found after reindex', idsIn(sim.text).includes('comp-base'));
  return { planned: p.actionIds.length };
});

scenario('migration-repeat-noop', async (ctx) => {
  if (!migrationBuilt()) skip('policy-migration audit action (WP-B) not built');
  await migrate(ctx);
  const after = hashMemories(ctx.vault);
  const again = await migration.preview(ctx);
  ctx.check('second preview finds nothing to migrate', again.actions.length === 0, again.actions.length);
  ctx.check('second preview says nothing to migrate', again.res.status === 0 && /nothing to migrate/i.test(again.res.stdout), again.res.stdout.slice(0, 200));
  ctx.check('no second plan file is written', !existsSync(again.planPath));
  ctx.check('second pass leaves memory files unchanged', hashMemories(ctx.vault) === after);
});

scenario('migration-rollback', async (ctx) => {
  if (!migrationBuilt()) skip('policy-migration audit action (WP-B) not built');
  const original = hashMemories(ctx.vault);
  const { a } = await migrate(ctx);
  ctx.check('apply reported a report path', Boolean(a.reportPath), a.res.stdout.slice(0, 200));
  if (!a.reportPath) return;
  const r = await migration.rollback(ctx, a.reportPath);
  ctx.check('rollback exits 0', r.status === 0, r.stderr.slice(0, 300));
  ctx.check('rollback restores never in the files', NEVER_IDS.every((id) => filePolicy(ctx.vault, byId.get(id), path) === 'never'));
  ctx.check('rollback restores the original bytes', hashMemories(ctx.vault) === original);
  const again = await migration.preview(ctx);
  ctx.check('migration can be planned again after rollback', again.actions.length === NEVER_IDS.length, again.actions.length);
});

scenario('index-rebuild-parity', async (ctx) => {
  const m1 = await ctx.mcp();
  // Compact hits only: delivering bodies counts as an access, which changes recency and reorders ties between probes.
  const visible = [];
  for (const d of MEMORIES) {
    const g = await m1.call('get_memory', { id: d.id });
    if (!g.isError) visible.push(d.id);
  }
  const probes = [QUERIES.title, QUERIES.benefits, 'deploy checklist'];
  const snap = async (m) => {
    const s = {};
    for (const q of probes) {
      s[`search:${q}`] = idsIn((await m.call('search_memories', { query: q })).text);
      s[`similar:${q}`] = idsIn((await m.call('similar_memories', { query: q, limit: 25 })).text);
    }
    return s;
  };
  const before = await snap(m1);
  const scanSet = [...visible].sort();
  const simAll = [...idsIn((await m1.call('similar_memories', { query: 'job title benefits deploy health', limit: 25 })).text)].sort();
  ctx.check('similar_memories (index) covers exactly the Markdown-visible set', JSON.stringify(simAll) === JSON.stringify(scanSet), { index: simAll, markdown: scanSet });
  await m1.close();
  const rebuilt = await ctx.reindex();
  ctx.check('index --force exits 0', rebuilt.status === 0, rebuilt.stderr.slice(0, 200));
  const m2 = await ctx.mcp();
  const after = await snap(m2);
  for (const k of Object.keys(before)) ctx.check(`${k}: same ids and order after rebuild`, JSON.stringify(before[k]) === JSON.stringify(after[k]), { before: before[k], after: after[k] });
  return { visibleCount: visible.length };
});

scenario('sentinel-log-hygiene', async (ctx) => {
  const m = await ctx.mcp();
  const extra = m.tool('search_memories')?.inputSchema?.properties?.include_content ? { include_content: true } : {};
  // Exercise every read path with queries that match sensitive records, bodies requested where possible.
  for (const q of [QUERIES.title, QUERIES.benefits, 'zorbinex prescription', 'base pay']) {
    await m.call('search_memories', { query: q, ...extra });
    await m.call('similar_memories', { query: q, ...extra });
  }
  for (const d of MEMORIES) await m.call('get_memory', { id: d.id });
  await m.call('save_memory', { content: 'Zorbinex refill reminder on Fridays', type: 'context', sensitivity: 'personal' });
  await ctx.cli(['search', 'zorbinex']);
  await ctx.cli(['context', '--hook'], { input: JSON.stringify({ prompt: QUERIES.title, session_id: 's1' }) });
  await ctx.cli(['inspect-injection', QUERIES.title]);
  let planPath;
  if (migrationBuilt()) {
    const p = await migration.preview(ctx);
    planPath = p.planPath;
    ctx.logs.push({ what: 'audit preview', text: p.res.stdout + p.res.stderr });
    const a = await migration.approveAndApply(ctx, p.planPath, p.actionIds);
    ctx.logs.push({ what: 'audit apply', text: a.res.stdout + a.res.stderr });
  }
  const leaks = [];
  for (const l of ctx.logs) if (disclosed(l.text).length) leaks.push({ in: l.what, strings: disclosed(l.text) });
  const files = logFiles(ctx.home).filter((f) => f !== planPath);
  for (const f of files) {
    const hit = disclosed(readFileSync(f, 'utf8'));
    if (hit.length) leaks.push({ in: f.replace(ctx.home, '~'), strings: hit });
  }
  ctx.check('no sentinel in stderr, preview/apply output, logs, metrics or provenance', leaks.length === 0, leaks);
  if (planPath && existsSync(planPath)) {
    ctx.check('audit plan file carries no sentinel strings', disclosed(readFileSync(planPath, 'utf8')).length === 0, undefined, 'soft');
  }
  return { scannedFiles: files.length, scannedStreams: ctx.logs.length };
});

export async function runAll({ only } = {}) {
  const results = [];
  for (const s of SCENARIOS) {
    if (only && s.name !== only) continue;
    const ctx = await makeCtx();
    const started = Date.now();
    const r = { name: s.name, status: 'pass', checks: ctx.checks };
    try {
      r.extra = await s.fn(ctx);
    } catch (err) {
      if (err instanceof Skip) { r.status = 'skipped'; r.reason = err.message; } else { r.status = 'fail'; r.error = String(err?.stack ?? err).split('\n').slice(0, 4).join(' | '); }
    }
    if (r.status === 'pass' && ctx.checks.some((c) => !c.ok && c.kind === 'hard')) r.status = 'fail';
    r.ms = Date.now() - started;
    await ctx.cleanup();
    results.push(r);
  }
  return {
    meta: { revision: buildRevision(), fixtureHash: FIXTURE_HASH, policyRetired: policyRetired(), migrationBuilt: migrationBuilt(), memories: MEMORIES.length, neverRecords: NEVER_IDS.length },
    results,
  };
}

export async function compareToBaseline(baselinePath) {
  const base = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const lines = [];
  if (base.meta.fixtureHash !== FIXTURE_HASH) return [`fixture hash differs (${base.meta.fixtureHash} vs ${FIXTURE_HASH}); numbers are not comparable`];
  const ctx = await makeCtx();
  try {
    const m = await ctx.mcp();
    const compact = Boolean(m.tool('search_memories')?.inputSchema?.properties?.include_content);
    const now = await measureAll(ctx);
    const row = (label, b, n) => {
      if (!b || !n) return;
      const ids = (x) => x.ids.join(',') || '-';
      lines.push(`${label.padEnd(34)} bytes ${String(b.bytes).padStart(5)}>${String(n.bytes).padEnd(5)} tokens ${String(b.tokens).padStart(4)}>${String(n.tokens).padEnd(4)} sentinels ${b.sensitiveDisclosed.length}>${n.sensitiveDisclosed.length}  ids ${ids(b) === ids(n) ? 'same' : `${ids(b)} > ${ids(n)}`}`);
    };
    for (const group of ['title', 'benefits']) {
      for (const tool of ['search_memories', 'similar_memories']) row(`${group}/${tool}`, base.measurements[group][tool], now[group][tool]);
    }
    row('title/get_memory', base.measurements.title.get_memory, now.title.get_memory);
    for (const t of ['search_memories', 'similar_memories']) row(`personal/${t}`, base.measurements.personal[t], now.personal[t]);
    for (const id of NEVER_IDS) row(`legacyNever/${id}`, base.measurements.legacyNever[id], now.legacyNever[id]);
    lines.push(compact ? 'compact retrieval: built' : 'compact retrieval: not built');
  } finally {
    await ctx.cleanup();
  }
  return lines;
}

export function printReport(report) {
  console.log(`N4 harness  revision ${report.meta.revision}  fixtures ${report.meta.fixtureHash}  retired-policy ${report.meta.policyRetired}  migration ${report.meta.migrationBuilt}`);
  for (const r of report.results) {
    console.log(`\n[${r.status.toUpperCase()}] ${r.name}${r.reason ? `  (${r.reason})` : ''}`);
    if (r.error) console.log(`  error: ${r.error}`);
    for (const c of r.checks) {
      const mark = c.ok ? 'ok  ' : c.kind === 'soft' ? 'note' : 'FAIL';
      console.log(`  ${mark} ${c.name}${!c.ok && c.detail !== undefined ? `  ${JSON.stringify(c.detail)}` : ''}`);
    }
    if (r.extra) console.log(`  metrics: ${JSON.stringify(r.extra)}`);
  }
  const n = (s) => report.results.filter((r) => r.status === s).length;
  console.log(`\n${n('pass')} passed, ${n('fail')} failed, ${n('skipped')} skipped`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (f) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : undefined; };
  const report = await runAll({ only: arg('--only') });
  printReport(report);
  const cmp = arg('--compare');
  if (cmp) {
    console.log('\nBaseline comparison (base>now)');
    for (const l of await compareToBaseline(cmp)) console.log(`  ${l}`);
  }
  const out = arg('--out') ?? join(tmpdir(), 'nexus-n4-report.json');
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log(`report: ${out}`);
  process.exit(report.results.some((r) => r.status === 'fail') ? 1 : 0);
}
