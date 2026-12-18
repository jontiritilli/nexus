#!/usr/bin/env node
// N7 functional harness: "maintain context autonomously". Drives the built CLI and MCP server in a
// throwaway HOME with a synthetic vault, deterministic embeddings and a stub model on loopback.
// Usage: node scripts/n7-harness/run.mjs [--out file] [--compare baseline.json] [--only text] [--no-fail] [--strict]
// Scenarios needing N7 behavior are driven for real and recorded as baseline failures on pre-N7 code.
// Steps that need an N7 library function probe dist and are recorded as pending while it is absent.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { FACTS, FIXTURE_HASH, turns } from './fixtures.mjs';
import {
  ROOT, baseEnv, buildRevision, callLib, capabilities, draft, findById, findByText, findFn, idsInOrder, interpretResolution,
  LIB_HOMES, openMcp, readEvents, readVault, run, startModel, writeTranscript,
} from './lib.mjs';

let CAPS = {};
let MODEL;

/** One isolated HOME, vault and stub-model state, plus helpers bound to them. */
function makeCtx() {
  const home = mkdtempSync(join(tmpdir(), 'nexus-n7-'));
  const vault = join(home, 'vault');
  mkdirSync(join(home, '.nexus'), { recursive: true });
  mkdirSync(join(home, 'dev', 'orbit'), { recursive: true });
  MODEL.respond({ actions: [], episode: null });
  MODEL.state.requests.length = 0;
  const env = baseEnv(home, vault, MODEL.url);
  const checks = [];
  const mcps = [];
  const sh = (args, opts = {}) => run(args, { env, cwd: opts.cwd ?? home, input: opts.input });
  const ctx = {
    home, vault, env, checks, caps: CAPS, model: MODEL, sh,
    /** A hard check. */
    check(name, ok, detail) { checks.push({ name, ok: Boolean(ok), ...(detail !== undefined ? { detail } : {}) }); },
    /** A check that cannot run yet: its N7 surface is absent. Never fails the scenario. */
    pending(name, reason) { checks.push({ name, ok: true, pending: true, detail: reason }); },
    /** Run `fn` as a hard check only when the capability exists, otherwise record it pending. */
    async gated(cap, name, fn) {
      if (!CAPS[cap]) return ctx.pending(name, `needs ${cap} (absent in this build)`);
      const r = await fn();
      ctx.check(name, r?.ok ?? r === true, r?.detail);
    },
    /** Save through the CLI (an explicit user write). Returns the new id. */
    async add(content, o = {}) {
      const args = ['add', content, '-t', o.type ?? 'context'];
      if (o.title) args.push('--title', o.title);
      if (o.tier) args.push('--tier', o.tier);
      if (o.project) args.push('--project', o.project);
      if (o.validFrom) args.push('--valid-from', o.validFrom);
      if (o.observedAt) args.push('--observed-at', o.observedAt);
      if (o.evidence) args.push('--evidence', o.evidence);
      if (o.sensitivity) args.push('--sensitivity', o.sensitivity);
      if (o.policy) args.push('--injection-policy', o.policy);
      if (o.tags) args.push('--tags', o.tags);
      const res = await sh(args);
      const id = res.stdout.match(/Saved: (\S+)/)?.[1];
      if (!id) throw new Error(`add failed: ${res.stderr || res.stdout}`);
      return id;
    },
    /** Run one extraction over a transcript the harness writes. */
    async extract(name, convo, { session = name, cwd, respond } = {}) {
      const path = join(home, 'transcripts', `${name}.jsonl`);
      writeTranscript(path, convo);
      if (respond) MODEL.respond(respond);
      return ctx.extractFile(path, { session, cwd });
    },
    async extractFile(path, { session, cwd } = {}) {
      const logFile = join(home, '.nexus', 'extract.log');
      const before = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').length : 0;
      const res = await sh(['extract', '--transcript', path, '--session-id', session, '--cwd', cwd ?? home]);
      const lines = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').slice(before).filter(Boolean) : [];
      return { res, ok: lines.some((l) => /Done:/.test(l)), log: lines.map((l) => l.replace(/^\[[^\]]*\]\s*/, '')), file: path };
    },
    async openMcp(name) { const m = await openMcp(env, home, name); mcps.push(m); return m; },
    /** Injected text for a query, as the context command prints it. `project` sets scope. */
    async context(query, project) {
      const args = ['context', query, '-n', '10', ...(project ? ['--project', project] : [])];
      return (await sh(args, { cwd: project ? join(home, 'dev', project) : home })).stdout;
    },
    async search(query, extra = []) { return (await sh(['search', query, '-n', '10', ...extra])).stdout; },
    byText: (text) => findByText(vault, text),
    byId: (id) => findById(vault, id),
    count: (text) => findByText(vault, text).length,
    events: () => readEvents(vault),
    async cleanup() {
      for (const m of mcps) await m.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    },
  };
  return ctx;
}

const SCENARIOS = [];
const scenario = (name, title, fn) => SCENARIOS.push({ name, title, fn });
const respondWith = (actions, episode = null) => ({ actions, episode });
const create = (content, title, refs, extra = {}) => ({ action: 'create', memory: draft({ content, title, evidence_refs: refs, ...extra }) });

// ---------------------------------------------------------------------------
// 1. Create and dedupe
// ---------------------------------------------------------------------------
scenario('01-create-dedupe', 'A second source stating the same fact reuses the record and counts once per source', async (ctx) => {
  const a = await ctx.extract('src-a', turns('a', [['user', 'I work at Quillfeather Robotics as a staff reliability engineer.'], ['assistant', 'Noted, thanks.']]),
    { session: 'sess-a', respond: respondWith([create(FACTS.employer, 'Employer', ['a-1'])]) });
  ctx.check('source A extraction succeeds', a.ok, a.log);
  ctx.check('source A creates the record', ctx.count('Quillfeather') === 1, ctx.count('Quillfeather'));
  const id = ctx.byText('Quillfeather')[0]?.id;
  const b = await ctx.extract('src-b', turns('b', [['user', 'Reminder: my employer is Quillfeather Robotics, I am a staff reliability engineer.'], ['assistant', 'Got it.']]),
    { session: 'sess-b', respond: respondWith([create(FACTS.employer, 'Employer', ['b-1'])]) });
  ctx.check('source B extraction succeeds', b.ok, b.log);
  ctx.check('source B reuses the record, no second copy', ctx.count('Quillfeather') === 1, ctx.count('Quillfeather'));
  ctx.check('the original id survives', Boolean(id && ctx.byId(id)), id);

  const mcp = await ctx.openMcp('client-1');
  const dup = await mcp.call('save_memory', { content: FACTS.employer, type: 'context' });
  ctx.check('save_memory refuses a near-duplicate without allow_duplicate', dup.isError || /similar|duplicate|already/i.test(dup.text), dup.text.slice(0, 200));
  ctx.check('refused save leaves one record', ctx.count('Quillfeather') === 1, ctx.count('Quillfeather'));

  const sessionsOf = () => new Set(ctx.events().filter((e) => e.memory_id === id).map((e) => e.session_id).filter(Boolean));
  await ctx.gated('corroboration', 'corroboration counts both independent sources (D7)', () => ({ ok: sessionsOf().size >= 2, detail: [...sessionsOf()] }));
  await ctx.extract('src-b-again', turns('c', [['user', 'Yes, still Quillfeather Robotics, staff reliability engineer.'], ['assistant', 'Ok.']]),
    { session: 'sess-b', respond: respondWith([create(FACTS.employer, 'Employer', ['c-1'])]) });
  await ctx.gated('corroboration', 'a repeat from the same source adds no new source', () => ({ ok: sessionsOf().size === 2, detail: [...sessionsOf()] }));
});

// ---------------------------------------------------------------------------
// 2. Correct in place
// ---------------------------------------------------------------------------
scenario('02-correct-in-place', 'Changing the employer keeps the title, id and unrelated details', async (ctx) => {
  const id = await ctx.add(FACTS.profileBefore, { title: 'Employment profile' });
  const before = ctx.byId(id);
  const r = await ctx.extract('fix', turns('f', [['user', 'Correction: my employer is now Marrowdale Labs, staff reliability engineer, still remote.'], ['assistant', 'Updated.']]), {
    session: 'sess-fix',
    respond: respondWith([{ action: 'update', id, patch: { content: FACTS.profileAfter, evidence_refs: ['f-1'] } }]),
  });
  ctx.check('extraction succeeds', r.ok, r.log);
  const after = ctx.byId(id);
  ctx.check('same id still resolves to one record', Boolean(after) && readVault(ctx.vault).filter((m) => m.id === id).length === 1);
  ctx.check('title survives', after?.title === before.title, after?.title);
  ctx.check('employer changed', Boolean(after?.body.includes('Marrowdale Labs')) && !after?.body.includes('Quillfeather'), after?.body);
  ctx.check('unrelated details survive', Boolean(after?.body.includes('Lisbon') && after?.body.includes('second week')), after?.body);
  ctx.check('no extra record created', readVault(ctx.vault).length === 1, readVault(ctx.vault).length);
  ctx.check('update is journaled', ctx.events().some((e) => e.memory_id === id && e.event === 'edited'), ctx.events().map((e) => e.event));
});

// ---------------------------------------------------------------------------
// 3. Supersede by date
// ---------------------------------------------------------------------------
scenario('03-supersede-by-date', 'A newer job title supersedes the old one, which stays as history', async (ctx) => {
  const oldId = await ctx.add(FACTS.titleOld, { title: 'Job title', validFrom: '2023-01-01T00:00:00.000Z' });
  const r = await ctx.extract('promo', turns('p', [['user', 'I was promoted: my job title is now Staff Engineer at Fernwick Systems.'], ['assistant', 'Congratulations.']]), {
    session: 'sess-promo',
    respond: respondWith([{ action: 'supersede', id: oldId, replacement: draft({ content: FACTS.titleNew, title: 'Job title', valid_from: '2025-06-01T00:00:00.000Z', evidence_refs: ['p-1'] }) }]),
  });
  ctx.check('extraction succeeds', r.ok, r.log);
  const old = ctx.byId(oldId);
  const next = ctx.byText('Staff Engineer')[0];
  ctx.check('old record kept as history, status superseded', old?.status === 'superseded' && old.body.includes('Senior Engineer'), old?.status);
  ctx.check('new record is active and carries the later valid_from', next?.status === 'active' && String(next.valid_from).startsWith('2025-06-01'), next && { status: next.status, valid_from: next.valid_from });
  ctx.check('new record points back at its predecessor', Boolean(next && (next.supersedes ?? []).includes(oldId)), next?.supersedes);
  const now = await ctx.context('job title Fernwick Systems');
  ctx.check('a current query returns the new title', now.includes('Staff Engineer'), now);
  ctx.check('a current query does not return the old title', !now.includes('Senior Engineer'), now);
});

// ---------------------------------------------------------------------------
// 4. Dates versus facts (pure conflict resolution)
// ---------------------------------------------------------------------------
scenario('04-dates-versus-facts', 'Different valid_from resolves by date; same rank, same date, different values is flagged and both stay active', async (ctx) => {
  const found = findFn(LIB_HOMES.resolveConflict, 'resolveConflict');
  if (!found) {
    ctx.pending('resolveConflict(a, b) picks the later valid_from', 'needs resolveConflict in dist/conflict.js');
    ctx.pending('same rank and date with different values is left contested', 'needs resolveConflict in dist/conflict.js');
    return;
  }
  const oldId = await ctx.add(FACTS.carOld, { title: 'Car', validFrom: '2023-01-01T00:00:00.000Z', observedAt: '2024-01-01T00:00:00.000Z' });
  const newId = await ctx.add(FACTS.carNew, { title: 'Car', validFrom: '2025-06-01T00:00:00.000Z', observedAt: '2024-01-01T00:00:00.000Z' });
  const petA = await ctx.add(FACTS.petA, { title: 'Pet', validFrom: '2025-01-01T00:00:00.000Z', observedAt: '2025-01-01T00:00:00.000Z' });
  const petB = await ctx.add(FACTS.petB, { title: 'Pet', validFrom: '2025-01-01T00:00:00.000Z', observedAt: '2025-01-01T00:00:00.000Z' });
  const ref = (id) => ({ $memory: ctx.byId(id).file, id });
  const dates = callLib(ctx.env, found, [ref(oldId), ref(newId)]);
  const byDate = interpretResolution(dates.value, { id: oldId }, { id: newId });
  ctx.check('different dates: the later valid_from wins, not contested', dates.ok && byDate.winner === newId && !byDate.contested, dates);
  const flipped = callLib(ctx.env, found, [ref(newId), ref(oldId)]);
  ctx.check('different dates: argument order does not matter', flipped.ok && interpretResolution(flipped.value, { id: oldId }, { id: newId }).winner === newId, flipped);
  const tie = callLib(ctx.env, found, [ref(petA), ref(petB)]);
  const tied = interpretResolution(tie.value, { id: petA }, { id: petB });
  ctx.check('same rank, same date, different values: contested with no winner', tie.ok && tied.contested && !tied.winner, tie);

  // D16: a verdict with no winner flags the pair. Both records stay active and one `flag` entry is journaled.
  const apply = findFn(['reflect'], 'applyConsolidationPlan');
  if (!apply) {
    ctx.pending('no winner: both records stay active and one flag entry is journaled', 'needs applyConsolidationPlan in dist/reflect.js');
    return;
  }
  const plan = { merges: [], deletions: [], updates: [], conflicts: [{ ids: [petA, petB], reason: 'different pets' }] };
  const flagEntries = () => {
    const file = join(ctx.vault, '_provenance', 'lifecycle.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r?.action === 'flag' && r.status === 'applied');
  };
  const applied = callLib(ctx.env, apply, [plan, [ref(petA), ref(petB)], {}]);
  ctx.check('no winner: both records stay active, neither is contested', applied.ok && ctx.byId(petA)?.status === 'active' && ctx.byId(petB)?.status === 'active', { applied, a: ctx.byId(petA)?.status, b: ctx.byId(petB)?.status });
  ctx.check('no winner: exactly one flag entry names the pair', flagEntries().length === 1 && [petA, petB].every((id) => flagEntries()[0]?.memory_ids?.includes(id)), flagEntries());
  const again = callLib(ctx.env, apply, [plan, [ref(petA), ref(petB)], {}]);
  ctx.check('no winner: a repeat pass adds no second flag entry', again.ok && flagEntries().length === 1, { again, entries: flagEntries().length });
});

// ---------------------------------------------------------------------------
// 5. Project override
// ---------------------------------------------------------------------------
scenario('05-project-override', 'A project preference beats a global one inside the project and never conflicts outside', async (ctx) => {
  const g = await ctx.add(FACTS.tabsGlobal, { type: 'preference', title: 'Indentation', tags: 'indent' });
  const p = await ctx.add(FACTS.spacesProject, { type: 'preference', title: 'Indentation', tier: 'project', project: 'orbit', tags: 'indent' });
  const q = 'indent source code';
  const inside = await ctx.context(q, 'orbit');
  const outside = await ctx.context(q);
  ctx.check('inside the project the project preference is injected', inside.includes('with spaces'), inside);
  ctx.check('inside the project the global preference is overridden, not injected beside it', !inside.includes('with tabs'), inside);
  ctx.check('outside the project the global preference is injected', outside.includes('with tabs'), outside);
  ctx.check('outside the project the project preference stays out', !outside.includes('with spaces'), outside);
  ctx.check('neither record is contested', ctx.byId(g)?.status === 'active' && ctx.byId(p)?.status === 'active', [ctx.byId(g)?.status, ctx.byId(p)?.status]);
});

// ---------------------------------------------------------------------------
// 6. Trust order
// ---------------------------------------------------------------------------
scenario('06-trust-order', 'An explicit user write beats an inferred extraction for the same subject', async (ctx) => {
  const explicit = await ctx.add(FACTS.employerExplicit, { title: 'Employer' });
  const r = await ctx.extract('infer', turns('i', [['user', 'My coworker said Marrowdale might be acquired by Fernwick Systems.'], ['assistant', 'Interesting.']]), {
    session: 'sess-infer',
    respond: respondWith([{
      action: 'supersede', id: explicit,
      replacement: draft({ content: FACTS.employerInferred, title: 'Employer', level: 'deductive', derived_from: [explicit], evidence_refs: ['i-1'] }),
    }]),
  });
  const kept = ctx.byId(explicit);
  ctx.check('the explicit record is not superseded by an inference', kept?.status === 'active', { status: kept?.status, run: r.log.slice(-2) });
  ctx.check('the explicit text is unchanged', Boolean(kept?.body.includes('Marrowdale Labs')), kept?.body);
  const injected = await ctx.context('user employer');
  ctx.check('a current query still returns the explicit employer', injected.includes('Marrowdale Labs'), injected);

  const found = findFn(LIB_HOMES.resolveConflict, 'resolveConflict');
  if (!found) {
    ctx.pending('resolveConflict ranks explicit over deductive', 'needs resolveConflict in dist/conflict.js');
    return;
  }
  const mcp = await ctx.openMcp('client-trust');
  const saved = await mcp.call('save_memory', { content: FACTS.employerInferred, type: 'context', title: 'Employer', level: 'deductive', derived_from: [explicit], allow_duplicate: true });
  const inferredId = saved.text.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0];
  const ref = (id) => ({ $memory: ctx.byId(id).file, id });
  const res = inferredId && callLib(ctx.env, found, [ref(inferredId), ref(explicit)]);
  ctx.check('resolveConflict: explicit wins over deductive', Boolean(res?.ok) && interpretResolution(res.value, { id: inferredId }, { id: explicit }).winner === explicit, res);
});

// ---------------------------------------------------------------------------
// 7. Retract whole
// ---------------------------------------------------------------------------
scenario('07-retract-whole', 'Disproven records are deleted and tombstoned; a model-only doubt becomes contested (D1)', async (ctx) => {
  // (a) explicit user retraction
  const bassoon = await ctx.add(FACTS.bassoon, { title: 'Bassoon' });
  const a = await ctx.extract('retract-a', turns('ra', [['user', 'Please forget that I play the bassoon. I never did.'], ['assistant', 'Removed.']]), {
    session: 'sess-ra',
    respond: respondWith([{ action: 'retract', id: bassoon, reason: 'User explicitly retracted this fact.', evidence_refs: ['ra-1'] }]),
  });
  ctx.check('explicit retraction: extraction succeeds', a.ok, a.log.slice(-2));
  ctx.check('explicit retraction: record deleted', !ctx.byId(bassoon), ctx.byId(bassoon)?.status);
  const sr = await ctx.search('bassoon orchestra');
  const sim = await ctx.sh(['similar', 'bassoon orchestra']);
  ctx.check('explicit retraction: removed from search and the vector index', !sr.includes(bassoon) && !sim.stdout.includes(bassoon), { search: sr.slice(0, 120), similar: sim.stdout.slice(0, 120) });

  // (b) the model alone doubts a record: contested, not deleted
  const city = await ctx.add(FACTS.reykjavik, { title: 'Home city' });
  const b = await ctx.extract('retract-b', turns('rb', [['assistant', 'You mentioned travel earlier, so Reykjavik may no longer be where you live.'], ['user', 'Ok.']]), {
    session: 'sess-rb',
    respond: respondWith([{ action: 'retract', id: city, reason: 'The model suspects this is out of date.', evidence_refs: ['rb-1'] }]),
  });
  ctx.check('model-only doubt: extraction succeeds', b.ok, b.log.slice(-2));
  ctx.check('model-only doubt: record is not deleted', Boolean(ctx.byId(city)), 'record missing');
  ctx.check('model-only doubt: record becomes contested', ctx.byId(city)?.status === 'contested', ctx.byId(city)?.status);

  // (c) a higher-trust record disproves an extracted one. The contradicted_by field is an assumed shape.
  const wrong = (await ctx.extract('seed-wrong', turns('sw', [['user', 'I drive a red Ferrari to work, I think.'], ['assistant', 'Ok.']]), {
    session: 'sess-sw', respond: respondWith([create(FACTS.hondaWrong, 'Commute car', ['sw-1'])]),
  }), ctx.byText('red Ferrari')[0]?.id);
  const right = await ctx.add(FACTS.hondaRight, { title: 'Commute car' });
  const c = await ctx.extract('retract-c', turns('rc', [['user', 'My commute car is a blue Honda Civic, not a Ferrari.'], ['assistant', 'Understood.']]), {
    session: 'sess-rc',
    respond: respondWith([{ action: 'retract', id: wrong, reason: 'Contradicted by a higher-trust explicit record.', contradicted_by: right, evidence_refs: ['rc-1'] }]),
  });
  ctx.check('higher-trust contradiction: extraction succeeds', c.ok, c.log.slice(-2));
  ctx.check('higher-trust contradiction: disproven record deleted', Boolean(wrong) && !ctx.byId(wrong), ctx.byId(wrong)?.status);
  ctx.check('higher-trust contradiction: the explicit record stays active', ctx.byId(right)?.status === 'active', ctx.byId(right)?.status);
});

// ---------------------------------------------------------------------------
// 8. Retract one claim
// ---------------------------------------------------------------------------
scenario('08-retract-one-claim', 'A compound record loses only the bad claim', async (ctx) => {
  const id = await ctx.add(FACTS.compound, { title: 'Work profile' });
  const r = await ctx.extract('claim', turns('c', [['user', 'The Lisbon office detail is wrong, I never said that. Everything else is right.'], ['assistant', 'I will drop only that.']]), {
    session: 'sess-claim',
    respond: respondWith([{ action: 'retract', id, claim: 'Office is in Lisbon.', content: FACTS.compoundAfter, reason: 'User disputed one claim.', evidence_refs: ['c-1'] }]),
  });
  ctx.check('extraction succeeds', r.ok, r.log.slice(-2));
  const after = ctx.byId(id);
  ctx.check('same id survives, record is still active', after?.status === 'active', after?.status);
  ctx.check('the bad claim is gone', Boolean(after) && !after.body.includes('Lisbon'), after?.body);
  ctx.check('the other claims survive', Boolean(after?.body.includes('Marrowdale Labs') && after.body.includes('platform reliability') && after.body.includes('second week')), after?.body);
  ctx.check('title survives', after?.title === 'Work profile', after?.title);
});

// ---------------------------------------------------------------------------
// 9. No resurrection
// ---------------------------------------------------------------------------
scenario('09-no-resurrection', 'A replayed transcript cannot restore a deleted claim; an explicit restatement can', async (ctx) => {
  const convo = turns('ax', [['user', 'I keep a pet axolotl named Biscuit.'], ['assistant', 'Lovely.']]);
  const first = await ctx.extract('axo-1', convo, { session: 'sess-ax1', respond: respondWith([create(FACTS.axolotl, 'Pet', ['ax-1'])]) });
  ctx.check('original extraction creates the record', first.ok && ctx.count('axolotl') === 1, first.log.slice(-2));
  const id = ctx.byText('axolotl')[0]?.id;
  const mcp = await ctx.openMcp('client-delete');
  const del = await mcp.call('delete_memory', { id });
  ctx.check('delete_memory removes it', !del.isError && ctx.count('axolotl') === 0, del.text);

  const replay = await ctx.extractFile(first.file, { session: 'sess-ax2' }); // same path: cursor already consumed
  const copy = join(ctx.home, 'transcripts', 'axo-replay.jsonl'); // a copy has a new transcript key, so the cursor does not help
  copyFileSync(first.file, copy);
  const again = await ctx.extractFile(copy, { session: 'sess-ax3' });
  ctx.check('replaying the original transcript is harmless to the deleted claim', replay.res.status === 0, replay.log.slice(-2));
  ctx.check('a replayed copy of the transcript does not restore the claim', ctx.count('axolotl') === 0, { count: ctx.count('axolotl'), log: again.log.slice(-3) });

  await ctx.add(FACTS.axolotl, { title: 'Pet' });
  ctx.check('a later explicit restatement returns it', ctx.count('axolotl') >= 1, ctx.count('axolotl'));
  const search = await ctx.search('axolotl Biscuit');
  ctx.check('and it is searchable again', /axolotl/i.test(search), search);
});

// ---------------------------------------------------------------------------
// 10. Contested lifecycle
// ---------------------------------------------------------------------------
scenario('10-contested-lifecycle', 'A contested record is withheld from injection, then resolves on new evidence', async (ctx) => {
  const id = await ctx.add(FACTS.editor, { title: 'Editor' });
  const before = await ctx.context('favorite editor Helix');
  ctx.check('active record is injected', before.includes('Helix'), before);
  const fb = await ctx.sh(['feedback', id, 'wrong']);
  ctx.check('a wrong verdict contests it', fb.status === 0 && ctx.byId(id)?.status === 'contested', ctx.byId(id)?.status);
  const withheld = await ctx.context('favorite editor Helix');
  ctx.check('contested record is withheld from injection', !withheld.includes('Helix'), withheld);
  const mcp = await ctx.openMcp('client-contested');
  const found = await mcp.call('search_memories', { query: 'favorite editor Helix' });
  ctx.check('contested record is withheld from default search', !found.text.includes(id), found.text.slice(0, 200));
  ctx.check('contested record is never deleted', Boolean(ctx.byId(id)));

  const r = await ctx.extract('confirm', turns('cf', [['user', 'Yes, Helix is still my favorite editor, I use it every day.'], ['assistant', 'Good to know.']]), {
    session: 'sess-confirm',
    respond: respondWith([{ action: 'update', id, patch: { confidence: 0.95, observed_at: '2026-02-01T00:00:00.000Z', evidence_refs: ['cf-1'] } }]),
  });
  ctx.check('new evidence extraction succeeds', r.ok, r.log.slice(-2));
  ctx.check('new evidence resolves the record back to active', ctx.byId(id)?.status === 'active', ctx.byId(id)?.status);
  const after = await ctx.context('favorite editor Helix');
  ctx.check('resolved record is injected again', after.includes('Helix'), after);
});

// ---------------------------------------------------------------------------
// 11. Merge
// ---------------------------------------------------------------------------
scenario('11-merge', 'Complementary records merge autonomously, keep the strictest policy, union evidence, and roll back', async (ctx) => {
  const m1 = await ctx.add(FACTS.mergeA, { type: 'preference', title: 'Editor', evidence: 'ev-1', tags: 'editor' });
  const m2 = await ctx.add(FACTS.mergeB, { type: 'preference', title: 'Editor', evidence: 'ev-2', tags: 'editor', sensitivity: 'personal', policy: 'automatic' });
  const seed1 = ctx.byId(m1);
  const seed2 = ctx.byId(m2);
  ctx.check('seed: both records exist with distinct sensitivity', ctx.byId(m1)?.sensitivity === 'normal' && ctx.byId(m2)?.sensitivity === 'personal', [ctx.byId(m1)?.sensitivity, ctx.byId(m2)?.sensitivity]);
  const plan = { merges: [{ ids: [m1, m2], newContent: FACTS.mergeAB, reason: 'Complementary editor preferences.' }], deletions: [], updates: [] };
  MODEL.respond((prompt) => (prompt.includes('reviewing a personal memory vault') ? plan : {}));
  const snapshot = () => readVault(ctx.vault).map((m) => `${m.id}:${m.body}`).sort().join('|');
  const before = snapshot();
  const dry = await ctx.sh(['reflect', '--dry-run']);
  ctx.check('reflect --dry-run previews the merge and changes nothing', dry.status === 0 && /Merge/.test(dry.stdout) && snapshot() === before, dry.stdout.slice(0, 300));

  const live = await ctx.sh(['reflect'], { input: '' }); // no stdin, so a y/N prompt would abort
  ctx.check('reflect merges without asking (D8)', live.status === 0 && !/Aborted/.test(live.stdout), live.stdout.slice(-300));
  const merged = ctx.byText('main editor with the font size')[0];
  ctx.check('the complementary records become one', Boolean(merged) && ctx.count('Editor preference') === 1, ctx.count('Editor preference'));
  ctx.check('merge keeps the strictest sensitivity', merged?.sensitivity === 'personal', merged?.sensitivity);
  const strict = { automatic: 0, on_request: 1 };
  ctx.check('merge keeps the stricter injection policy', Boolean(merged) && strict[merged.injection_policy] >= Math.max(strict[seed1.injection_policy], strict[seed2.injection_policy]), merged?.injection_policy);
  ctx.check('merge unions evidence', Boolean(merged) && (merged.evidence_refs ?? []).includes('ev-1') && (merged.evidence_refs ?? []).includes('ev-2'), merged?.evidence_refs);

  const found = findFn(LIB_HOMES.rollbackLifecycleOp, 'rollbackLifecycleOp');
  if (!found) {
    ctx.pending('merge rolls back cleanly', 'needs rollbackLifecycleOp (WP-A)');
    return;
  }
  const op = [...ctx.events()].reverse().find((e) => (e.op_id || e.opId || e.operation_id) && /merge/i.test(`${e.event} ${e.action}`));
  const opId = op && (op.op_id || op.opId || op.operation_id);
  ctx.check('merge wrote a journal entry with an op id', Boolean(opId), ctx.events().slice(-3));
  if (opId) {
    const res = callLib(ctx.env, found, [opId]);
    ctx.check('rollback succeeds', res.ok, res);
    ctx.check('rollback restores both original records and removes the merge', ctx.count(FACTS.mergeA) === 1 && ctx.count(FACTS.mergeB) === 1 && ctx.count('main editor with the font size') === 0, readVault(ctx.vault).map((m) => m.body));
  }
});

// ---------------------------------------------------------------------------
// 12. Priority
// ---------------------------------------------------------------------------
scenario('12-priority', 'Ranking moves as expected after helpful, wrong and stale feedback', async (ctx) => {
  const ids = {};
  for (const v of ['red', 'green', 'blue']) ids[v] = await ctx.add(FACTS.coffee(v), { type: 'preference', title: `Coffee ${v}`, tags: 'coffee' });
  const q = 'coffee order preference oat milk';
  const order = async () => idsInOrder(await ctx.search(q), Object.values(ids));
  const start = await order();
  ctx.check('all three records rank before feedback', start.length === 3, start);
  for (let i = 0; i < 4; i++) await ctx.sh(['feedback', ids.green, 'helpful']);
  const afterHelpful = await order();
  ctx.check('helpful feedback lifts the record to first', afterHelpful[0] === ids.green, afterHelpful);
  ctx.check('helpful raises weight', (ctx.byId(ids.green)?.weight ?? 0) > 0.6, ctx.byId(ids.green)?.weight);
  await ctx.sh(['feedback', ids.red, 'wrong']);
  const afterWrong = await order();
  const redAt = afterWrong.indexOf(ids.red);
  ctx.check('wrong feedback drops the record below its peers', redAt === -1 || redAt === afterWrong.length - 1, afterWrong);
  ctx.check('wrong feedback lowers confidence and contests it', ctx.byId(ids.red)?.status === 'contested' && ctx.byId(ids.red)?.confidence < 1, [ctx.byId(ids.red)?.status, ctx.byId(ids.red)?.confidence]);
  await ctx.sh(['feedback', ids.blue, 'stale']);
  ctx.check('stale feedback archives the record', ctx.byId(ids.blue)?.status === 'archived', ctx.byId(ids.blue)?.status);
  const injected = await ctx.context(q);
  ctx.check('archived record is not injected', !injected.includes('blue'), injected);
  ctx.check('the helpful record is injected', injected.includes('green'), injected);
});

// ---------------------------------------------------------------------------
// 13. Failure modes
// ---------------------------------------------------------------------------
scenario('13-failure-modes', 'Concurrent edits, a missing vector, an interrupted run and rollback leave the vault consistent', async (ctx) => {
  const id = await ctx.add(FACTS.gardenA, { title: 'Balcony garden', tags: 'garden' });
  // concurrent edits
  const results = await Promise.all(Array.from({ length: 6 }, () => ctx.sh(['feedback', id, 'helpful'])));
  const rec = ctx.byId(id);
  ctx.check('concurrent feedback: every call exits 0', results.every((r) => r.status === 0), results.map((r) => r.status));
  ctx.check('concurrent feedback: no lost update, weight is 0.5 + 6 steps', Math.abs((rec?.weight ?? 0) - 0.8) < 0.001, rec?.weight);
  ctx.check('concurrent feedback: one journal event per call', ctx.events().filter((e) => e.memory_id === id && e.event === 'feedback').length === 6, ctx.events().filter((e) => e.memory_id === id).length);

  // missing vector
  rmSync(join(ctx.vault, '_lancedb'), { recursive: true, force: true });
  const kw = await ctx.search('chili peppers');
  ctx.check('missing vector index: keyword search still answers', kw.includes(id), kw);
  const sim = await ctx.sh(['similar', 'chili peppers on the balcony']);
  ctx.check('missing vector index: similar degrades without crashing', sim.status === 0, sim.stderr.slice(0, 200));
  const idx = await ctx.sh(['index']);
  const rebuilt = await ctx.sh(['similar', 'chili peppers on the balcony']);
  ctx.check('index rebuilds the vector', idx.status === 0 && rebuilt.stdout.includes(id), rebuilt.stdout.slice(0, 200));

  // retries do not duplicate
  const convo = turns('rt', [['user', 'I keep a weekly watering schedule for the herbs.'], ['assistant', 'Ok.']]);
  const first = await ctx.extract('retry', convo, { session: 'sess-retry', respond: respondWith([create(FACTS.gardenB, 'Watering', ['rt-1'])]) });
  const path = first.file;
  rmSync(join(ctx.home, '.nexus', 'extract-state.json'), { force: true });
  const second = await ctx.extractFile(path, { session: 'sess-retry' });
  ctx.check('retry after lost cursor state does not duplicate', first.ok && second.res.status === 0 && ctx.count('watering schedule') === 1, { count: ctx.count('watering schedule'), log: second.log.slice(-2) });

  // interruption before any write
  MODEL.respond({ merges: [], deletions: [], updates: [] });
  const before = readVault(ctx.vault).map((m) => `${m.id}:${m.body}`).sort().join('|');
  const killed = await run(['reflect'], { env: ctx.env, cwd: ctx.home, input: '', timeoutMs: 1 });
  const afterKill = readVault(ctx.vault).map((m) => `${m.id}:${m.body}`).sort().join('|');
  ctx.check('a run killed before it writes leaves the vault unchanged', afterKill === before, killed.status);
  ctx.pending('an interrupted merge (killed mid-apply) recovers on retry', CAPS.lifecycleModule ? 'needs a crash injection point in the lifecycle module (not defined by the plan)' : 'needs src/lifecycle.ts (WP-C)');

  // rollback
  const rb = findFn(LIB_HOMES.rollbackLifecycleOp, 'rollbackLifecycleOp');
  if (!rb) {
    ctx.pending('rollback of a delete restores a consistent vault', 'needs rollbackLifecycleOp (WP-A)');
  } else {
    const mcp = await ctx.openMcp('client-rollback');
    await mcp.call('delete_memory', { id });
    const op = [...ctx.events()].reverse().find((e) => (e.op_id || e.opId || e.operation_id) && e.memory_id === id);
    const opId = op && (op.op_id || op.opId || op.operation_id);
    const res = opId ? callLib(ctx.env, rb, [opId]) : { ok: false, error: 'delete wrote no op id' };
    ctx.check('rollback of a delete restores the record, searchable again', res.ok && Boolean(ctx.byId(id)) && (await ctx.search('chili peppers')).includes(id), res);
  }

  // final consistency
  const all = readVault(ctx.vault);
  ctx.check('vault consistent: unique ids, every file parses', new Set(all.map((m) => m.id)).size === all.length && all.every((m) => m.status), all.length);
  const stray = [];
  const walk = (d) => { for (const n of readdirSyncSafe(d)) { if (n.name.startsWith('_lancedb')) continue; if (n.isDirectory) walk(join(d, n.name)); else if (/\.(lock|tmp)|\.tmp-|\.lock$/.test(n.name)) stray.push(n.name); } };
  walk(ctx.vault);
  ctx.check('vault consistent: no leftover lock or temp files', stray.length === 0, stray);
});

// ---------------------------------------------------------------------------
// 14. Second client
// ---------------------------------------------------------------------------
scenario('14-second-client', 'A second client sees the same current facts and none of the removed ones', async (ctx) => {
  const gone = await ctx.add(FACTS.gardenA, { title: 'Balcony garden', tags: 'garden' });
  const old = await ctx.add(FACTS.gardenB, { title: 'Watering', tags: 'garden' });
  const a = await ctx.openMcp('client-a');
  const b = await ctx.openMcp('client-b');
  const prime = await b.call('search_memories', { query: 'garden chili peppers watering schedule' });
  ctx.check('client B sees both records before the change', prime.text.includes(gone) && prime.text.includes(old), prime.text.slice(0, 300));
  const del = await a.call('delete_memory', { id: gone });
  const saved = await a.call('save_memory', { content: 'The user keeps a weekly watering schedule for the herbs: every Sunday morning.', type: 'context', title: 'Watering', tags: ['garden'], allow_duplicate: true });
  const next = saved.text.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0];
  const sup = next && (await a.call('supersede_memory', { predecessor_id: old, successor_id: next }));
  ctx.check('client A deletes, saves and supersedes', !del.isError && Boolean(next) && !sup?.isError, [del.text, saved.text, sup?.text]);
  const seen = await b.call('search_memories', { query: 'garden chili peppers watering schedule' });
  ctx.check('client B sees the new record', Boolean(next) && seen.text.includes(next), seen.text.slice(0, 300));
  ctx.check('client B does not see the deleted record', !seen.text.includes(gone), seen.text.slice(0, 300));
  ctx.check('client B does not see the superseded record by default', !seen.text.includes(old), seen.text.slice(0, 300));
  const get = await b.call('get_memory', { id: gone });
  ctx.check('client B cannot fetch the deleted record', get.isError || /not found/i.test(get.text), get.text.slice(0, 120));
  const list = await b.call('list_memories', {});
  ctx.check('client B list shows the new record and not the deleted one', Boolean(next) && list.text.includes(next) && !list.text.includes(gone), list.text.slice(0, 300));
  // A long-lived server may cache reads for a short time. Wait that out and look again.
  await new Promise((ok) => setTimeout(ok, 11000));
  const settled = await b.call('search_memories', { query: 'garden chili peppers watering schedule' });
  ctx.check('after the read cache expires client B sees the new record and neither removed one', Boolean(next) && settled.text.includes(next) && !settled.text.includes(gone) && !settled.text.includes(old), settled.text.slice(0, 300));
  const cli = await ctx.context('watering schedule herbs chili peppers');
  ctx.check('a CLI client agrees: new fact injected, removed ones absent', cli.includes('every Sunday') && !cli.includes('chili') && !cli.includes('weekly watering schedule for the herbs.'), cli);
  const viewA = (await a.call('search_memories', { query: 'garden chili peppers watering schedule' })).text;
  ctx.check('clients A and B return the same results', viewA === settled.text);
});

// ---------------------------------------------------------------------------
// 15. Incremental reflect (Part 2, WP-G). New scenario: not in baseline.json.
// ---------------------------------------------------------------------------
scenario('15-incremental-reflect', 'A second dream pass over an unchanged vault sends no batches, a changed memory sends only itself plus neighbors', async (ctx) => {
  const topics = ['espresso grinder', 'trail running shoes', 'sourdough starter', 'film camera', 'bike commute', 'vinyl records', 'tea brewing'];
  const ids = [];
  for (const [i, topic] of topics.entries()) ids.push(await ctx.add(`The user keeps notes about their ${topic} routine, entry ${i + 1}.`, { type: 'context', title: `Note ${i + 1}`, tags: `incr${i}` }));
  const isReflect = (r) => r.prompt.includes('reviewing a personal memory vault');
  const reflectCalls = () => MODEL.state.requests.filter(isReflect);
  const idsIn = (prompt) => [...prompt.matchAll(/^ID: (\S+)$/gm)].map((m) => m[1]);
  MODEL.respond((prompt) => (prompt.includes('reviewing a personal memory vault') ? { merges: [], deletions: [], updates: [], conflicts: [] } : {}));

  MODEL.state.requests.length = 0;
  const first = await ctx.sh(['dream']);
  ctx.check('first dream pass succeeds', first.status === 0, first.stderr.slice(0, 200) || first.stdout.slice(-200));
  const firstCalls = reflectCalls();
  ctx.check('the first pass reviews every memory', firstCalls.length >= 1 && new Set(firstCalls.flatMap((r) => idsIn(r.prompt))).size === ids.length, firstCalls.map((r) => idsIn(r.prompt).length));
  ctx.check('the first pass records its state', existsSync(join(ctx.vault, '_provenance', 'reflect-state.json')));
  ctx.check('the dream log line reports token usage', /input \/ \d+ output tokens/.test((await ctx.sh(['dream', 'log', '-n', '1'])).stdout));

  MODEL.state.requests.length = 0;
  const second = await ctx.sh(['dream']);
  ctx.check('second dream pass succeeds', second.status === 0, second.stderr.slice(0, 200));
  ctx.check('a second pass over an unchanged vault sends no batches', reflectCalls().length === 0, reflectCalls().length);

  const target = ids[2];
  const mcp = await ctx.openMcp('incr-editor');
  const edit = await mcp.call('update_memory', { id: target, content: 'The user keeps notes about their sourdough starter routine, now fed twice a day.' });
  ctx.check('seed: a memory is edited', !edit.isError, edit.text.slice(0, 200));
  MODEL.state.requests.length = 0;
  const third = await ctx.sh(['dream']);
  ctx.check('third dream pass succeeds', third.status === 0, third.stderr.slice(0, 200));
  const calls = reflectCalls();
  const sent = calls.flatMap((r) => idsIn(r.prompt));
  ctx.check('a changed memory sends one batch', calls.length === 1, calls.length);
  ctx.check('the batch holds the changed memory plus at most 3 neighbors, not the whole vault', sent.includes(target) && sent.length <= 4 && sent.length < ids.length, sent);

  MODEL.state.requests.length = 0;
  await ctx.sh(['dream']);
  ctx.check('after the change is reviewed, the next pass is silent again', reflectCalls().length === 0, reflectCalls().length);

  MODEL.state.requests.length = 0;
  const manual = await ctx.sh(['reflect']);
  ctx.check('manual reflect still reviews the whole vault', manual.status === 0 && new Set(reflectCalls().flatMap((r) => idsIn(r.prompt))).size === ids.length, reflectCalls().length);
});

function readdirSyncSafe(d) {
  try {
    return readdirSync(d, { withFileTypes: true }).map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Runner and report
// ---------------------------------------------------------------------------
async function runScenario(sc) {
  const ctx = makeCtx();
  try {
    await sc.fn(ctx);
  } catch (err) {
    ctx.checks.push({ name: 'scenario ran to completion', ok: false, detail: String(err?.stack ?? err).split('\n').slice(0, 4).join(' | ') });
  } finally {
    await ctx.cleanup();
  }
  const real = ctx.checks.filter((c) => !c.pending);
  const failed = real.filter((c) => !c.ok);
  const pendingChecks = ctx.checks.filter((c) => c.pending).length;
  // pass: every concrete check holds. pending: nothing concrete could run. fail: a concrete check failed.
  const status = failed.length ? 'fail' : real.length === 0 ? 'pending' : 'pass';
  return { name: sc.name, title: sc.title, status, pendingChecks, checks: ctx.checks };
}

export async function runAll({ only } = {}) {
  CAPS = capabilities();
  MODEL = await startModel();
  const results = [];
  try {
    for (const sc of SCENARIOS) if (!only || sc.name.includes(only)) results.push(await runScenario(sc));
  } finally {
    await MODEL.close();
  }
  return {
    meta: { revision: buildRevision(), fixtureHash: FIXTURE_HASH, capabilities: CAPS, node: process.version, ranAt: new Date().toISOString() },
    results,
  };
}

/** Classify a result against its baseline entry. */
export function classify(now, base) {
  if (!base) return now.status === 'pass' ? 'new-pass' : 'new-' + now.status;
  const good = (s) => s === 'pass';
  if (good(now.status) && good(base.status)) return now.pendingChecks > (base.pendingChecks ?? 0) ? 'regression' : 'pass';
  if (good(now.status)) return 'progress';
  if (good(base.status)) return 'regression';
  if (now.status === 'fail' && base.status === 'pending') return 'new-fail';
  return 'baseline-' + now.status;
}

export function printReport(report, base) {
  const tally = {};
  for (const r of report.results) {
    const b = base?.results.find((x) => x.name === r.name);
    const cls = classify(r, b);
    r.class = cls;
    tally[cls] = (tally[cls] ?? 0) + 1;
    const label = { pass: 'PASS', progress: 'PROGRESS', regression: 'REGRESSION', 'new-fail': 'NEW-FAIL', 'baseline-fail': 'BASELINE-FAIL', 'baseline-pending': 'PENDING' }[cls] ?? cls.toUpperCase();
    const extra = r.pendingChecks ? ` (${r.pendingChecks} pending check${r.pendingChecks > 1 ? 's' : ''})` : '';
    console.log(`${label.padEnd(13)} ${r.name}: ${r.title}${extra}${b ? `  [baseline ${b.status.toUpperCase()} > now ${r.status.toUpperCase()}]` : ''}`);
    for (const c of r.checks) {
      if (c.pending) console.log(`        pending: ${c.name} -- ${c.detail}`);
      else if (!c.ok) console.log(`        FAILED: ${c.name}${c.detail !== undefined ? ` ${JSON.stringify(c.detail).slice(0, 260)}` : ''}`);
    }
  }
  console.log(`\n${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(', ')}. rev ${report.meta.revision}, fixtures ${report.meta.fixtureHash}`);
  console.log(`capabilities: ${Object.entries(report.meta.capabilities).map(([k, v]) => `${k}=${v ? 'yes' : 'no'}`).join(' ')}`);
  if (base && base.meta.fixtureHash !== report.meta.fixtureHash) console.log('WARNING: fixture sets differ from the baseline, deltas are not comparable.');
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
  if (!existsSync(join(ROOT, 'dist', 'index.js'))) {
    console.error('dist/index.js missing. Run `pnpm build` first.');
    process.exit(2);
  }
  const report = await runAll({ only: arg('--only') });
  const out = arg('--out') ?? join(tmpdir(), 'nexus-n7-report.json');
  const baselinePath = arg('--compare') ?? join(ROOT, 'scripts', 'n7-harness', 'baseline.json');
  printReport(report, existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : undefined);
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log(`report: ${out}`);
  const bad = report.results.some((r) => ['regression', 'new-fail'].includes(r.class));
  const notPass = report.results.some((r) => r.status !== 'pass');
  process.exit(!process.argv.includes('--no-fail') && (bad || (process.argv.includes('--strict') && notPass)) ? 1 : 0);
}
