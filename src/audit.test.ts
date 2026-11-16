import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { analyzeVault, compoundStructure } from './audit.js';
import { computeActionId, computePlanHash, fingerprintVault, validateAuditPlan } from './audit-plan.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-audit-'));
  roots.push(root);
  return root;
}

async function writeMemory(
  root: string,
  id: string,
  content: string,
  overrides: Record<string, unknown> = {},
  location = join('global', 'context'),
): Promise<string> {
  const path = join(root, location, `${id}.md`);
  await mkdir(join(root, location), { recursive: true });
  const created = '2026-01-01T00:00:00.000Z';
  const data: Record<string, unknown> = {
    schema_version: 2,
    id,
    type: 'context',
    tier: location.startsWith('projects/') ? 'project' : 'global',
    project: location.startsWith('projects/') ? location.split('/')[1] : '',
    canonical_project_id: location.startsWith('projects/') ? location.split('/')[1] : '',
    tags: ['audit'],
    created,
    last_accessed: created,
    last_decayed: created,
    access_count: 0,
    confidence: 1,
    weight: 0.5,
    summary: content.split('\n')[0].slice(0, 240),
    status: 'active',
    supersedes: [],
    observed_at: created,
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
    ...overrides,
  };
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) delete data[key];
  }
  await writeFile(path, matter.stringify(`\n${content}`, data), 'utf-8');
  return path;
}

describe('analyzeVault', () => {
  it('flags derived memories whose sources are inactive or gone, but not lineage-only links', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'source-archived', 'An old premise.', { status: 'archived', last_validated: '2026-01-01T00:00:00.000Z' });
    await writeMemory(root, 'source-active', 'A live premise.', { last_validated: '2026-01-01T00:00:00.000Z' });
    await writeMemory(root, 'deduced', 'A conclusion.', {
      level: 'deductive', derived_from: ['source-archived', 'source-active', 'source-deleted'], last_validated: '2026-01-01T00:00:00.000Z',
    });
    await writeMemory(root, 'split-successor', 'A split piece.', {
      derived_from: ['source-archived'], last_validated: '2026-01-01T00:00:00.000Z',
    });

    const analysis = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' });
    const orphans = analysis.plan.actions.filter((action) => action.action_type === 'derivation-orphan');
    expect(orphans).toHaveLength(1);
    expect(orphans[0]).toMatchObject({ memory_ids: ['deduced'], review_required: true, mutation: { kind: 'manual' } });
    expect(orphans[0].evidence).toEqual(expect.arrayContaining(['source-archived: archived', 'source-deleted: deleted']));
  });

  it('seeds last_validated from the latest of helpful feedback, last access, and creation', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'accessed', 'Accessed memory.', { last_accessed: '2026-06-01T00:00:00.000Z' });
    await writeMemory(root, 'praised', 'Praised memory.', { last_accessed: '2026-03-01T00:00:00.000Z' });
    await writeMemory(root, 'already-validated', 'Validated memory.', { last_validated: '2026-02-01T00:00:00.000Z' });
    await writeMemory(root, 'archived', 'Archived memory.', { status: 'archived' });
    await mkdir(join(root, '_provenance'), { recursive: true });
    await writeFile(join(root, '_provenance', 'events.jsonl'), [
      { ts: '2026-07-01T00:00:00.000Z', memory_id: 'praised', event: 'feedback', outcome: 'helpful' },
      { ts: '2026-08-01T00:00:00.000Z', memory_id: 'praised', event: 'feedback', outcome: 'wrong' },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf-8');

    const analysis = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
      build: 'test-build',
    });

    const seeds = Object.fromEntries(analysis.plan.actions
      .filter((action) => action.action_type === 'validation-backfill')
      .map((action) => [action.memory_ids[0], (action.mutation as { patch: { last_validated: string } }).patch.last_validated]));
    expect(seeds).toEqual({
      accessed: '2026-06-01T00:00:00.000Z',
      praised: '2026-07-01T00:00:00.000Z',
    });
    expect(analysis.plan.actions.find((action) => action.action_type === 'validation-backfill'))
      .toMatchObject({ risk: 'low', review_required: false });
  });

  it('backfills citations from mentioned code paths and reports citations that no longer resolve', async () => {
    const root = await makeRoot();
    const devRoot = join(root, 'dev');
    await mkdir(join(devRoot, 'demo-repo', 'src'), { recursive: true });
    await writeFile(join(devRoot, 'demo-repo', 'src', 'audit-plan.ts'), 'a\nb\nexport function fingerprintVault() {}\n');
    await writeMemory(
      root,
      'mentions-code',
      'fingerprintVault (src/audit-plan.ts:3) hashes files; see https://example.com/docs/page.md and src/missing.ts.',
      {},
      join('projects', 'demo-repo', 'context'),
    );
    await writeMemory(
      root,
      'detached',
      'The old helper lived elsewhere.',
      { citations: [{ file: 'src/removed.ts' }] },
      join('projects', 'demo-repo', 'context'),
    );

    const analysis = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
      build: 'test-build',
      devRoot,
    });

    const backfill = analysis.plan.actions.find((action) => action.action_type === 'citation-backfill');
    expect(backfill).toMatchObject({
      memory_ids: ['mentions-code'],
      risk: 'low',
      review_required: false,
      mutation: { kind: 'update', patch: { citations: [{ file: 'src/audit-plan.ts', line_start: 3 }] } },
    });
    const invalid = analysis.plan.actions.find((action) => action.action_type === 'citation-invalid');
    expect(invalid).toMatchObject({
      memory_ids: ['detached'],
      review_required: true,
      mutation: { kind: 'manual' },
    });
    expect(invalid?.evidence).toContain('src/removed.ts: missing');
    expect(validateAuditPlan(analysis.plan)).toBe(analysis.plan);
  });

  it('does not re-report duplicate pairs already linked by supersession or a split', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'linked-keeper', 'Sync env files on config changes.', { supersedes: ['linked-loser'] });
    await writeMemory(root, 'linked-loser', 'Sync env files on config changes.', { status: 'superseded' });
    await writeMemory(root, 'split-original', 'Filter root cause notes.', {
      status: 'archived',
      evidence_refs: ['split into split-successor (root cause)'],
    });
    await writeMemory(root, 'split-successor', 'Filter root cause notes.');

    const analysis = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
      build: 'test-build',
    });

    expect(analysis.plan.actions.filter((action) => action.action_type === 'exact-duplicate')).toEqual([]);
  });

  it('flags only unused or malformed project aliases as alias-stale', async () => {
    const root = await makeRoot();
    const devRoot = join(root, 'dev');
    await mkdir(join(devRoot, 'Dir-Slug'), { recursive: true });
    await writeMemory(root, 'dir-held', 'Held by physical directory.', {}, join('projects', 'dir-held-slug', 'context'));
    await writeMemory(root, 'value-held', 'Held by stored value.', { project: 'Value-Slug', canonical_project_id: 'value-slug' }, join('projects', 'elsewhere', 'context'));
    await mkdir(join(root, '_config'), { recursive: true });
    await writeFile(join(root, '_config', 'project-aliases.json'), JSON.stringify({ aliases: {
      'dir-held-slug': 'x', 'value-slug': 'x', 'dir-slug': 'x', 'unused-slug': 'x', 'empty-target': '', 'same-slug': 'same-slug',
    } }), 'utf-8');

    const analysis = await analyzeVault(root, { semantic: false, devRoot });
    const stale = analysis.plan.actions.filter((action) => action.action_type === 'alias-stale');
    expect(stale.map((action) => (action.mutation as { alias: string }).alias).sort()).toEqual(['empty-target', 'same-slug', 'unused-slug']);
    for (const action of stale) {
      expect(action.review_required).toBe(true);
      expect(['low', 'medium']).toContain(action.risk);
    }
    expect(validateAuditPlan(JSON.parse(JSON.stringify(analysis.plan)))).toBeTruthy();
  });

  it('does not call an alias stale when the dev root is missing, except malformed ones', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'unrelated', 'Unrelated fact.');
    await mkdir(join(root, '_config'), { recursive: true });
    await writeFile(join(root, '_config', 'project-aliases.json'), JSON.stringify({ aliases: { 'unused-slug': 'x', 'same-slug': 'same-slug' } }), 'utf-8');

    const analysis = await analyzeVault(root, { semantic: false, devRoot: join(root, 'no-such-dev') });
    const stale = analysis.plan.actions.filter((action) => action.action_type === 'alias-stale');
    expect(stale.map((action) => (action.mutation as { alias: string }).alias)).toEqual(['same-slug']);
  });

  it('finds exact duplicates, empty records, and malformed metadata without changing the vault', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'duplicate-a', 'The database is Postgres.');
    await writeMemory(root, 'duplicate-b', '  The database   is POSTGRES.  ');
    await writeMemory(root, 'empty', '', { summary: '' });
    const malformed = await writeMemory(root, 'malformed', 'Broken metadata');
    const malformedDocument = matter(await readFile(malformed, 'utf-8'));
    delete malformedDocument.data.id;
    malformedDocument.data.weight = Number.NaN;
    await writeFile(malformed, matter.stringify(malformedDocument.content, malformedDocument.data), 'utf-8');
    await writeFile(
      join(root, 'global', 'context', 'unparseable.md'),
      '---\ntags: [unterminated\n---\nUnreadable frontmatter',
      'utf-8',
    );

    const before = await fingerprintVault(root);
    const first = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
      build: 'test-build',
    });
    const second = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
      build: 'test-build',
    });
    const after = await fingerprintVault(root);

    expect(after).toEqual(before);
    expect(first.plan.actions.some((action) => action.action_type === 'exact-duplicate')).toBe(true);
    expect(first.plan.actions.some((action) => action.action_type === 'empty-memory')).toBe(true);
    expect(first.plan.actions.some((action) => action.action_type === 'malformed-memory')).toBe(true);
    expect(first.plan.actions.some((action) => action.action_type === 'schema-upgrade')).toBe(true);
    const firstActions = first.plan.actions.map((action) => ({ id: action.action_id, type: action.action_type, memories: action.memory_ids }));
    const secondActions = second.plan.actions.map((action) => ({ id: action.action_id, type: action.action_type, memories: action.memory_ids }));
    expect(firstActions, JSON.stringify({ firstActions, secondActions })).toEqual(secondActions);
    expect(first.plan.plan_hash).toBe(second.plan.plan_hash);
    expect(validateAuditPlan(first.plan)).toBe(first.plan);
    const tampered = structuredClone(first.plan);
    tampered.actions[0].explanation = 'silently changed';
    expect(() => validateAuditPlan(tampered)).toThrow(/hash mismatch/i);
    const relabeled = structuredClone(first.plan);
    relabeled.actions[0].action_id = 'audit-0000000000000000';
    relabeled.plan_hash = computePlanHash(relabeled);
    expect(() => validateAuditPlan(relabeled)).toThrow(/action ID mismatch/i);
    const invalidMutation = structuredClone(first.plan);
    const repair = invalidMutation.actions.find((action) => action.mutation.kind === 'repair')!;
    if (repair.mutation.kind !== 'repair') throw new Error('Expected repair action');
    repair.mutation.patch.schema_version = 99;
    const { action_id: _actionId, decision: _decision, ...repairPayload } = repair;
    repair.action_id = computeActionId(repairPayload);
    invalidMutation.plan_hash = computePlanHash(invalidMutation);
    expect(() => validateAuditPlan(invalidMutation)).toThrow(/schema_version is invalid/i);
  });

  it('proposes semantic near-duplicates as mandatory review actions', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'one', 'The production database is PostgreSQL.');
    await writeMemory(root, 'two', 'Postgres is used by the production service.');
    await writeMemory(root, 'four', 'Production persistence runs on a Postgres database.');
    await writeMemory(root, 'three', 'The interface uses a blue color palette.');
    const embedder = vi.fn(async (text: string) =>
      text.includes('blue') ? [0, 1] : [1, 0],
    );

    const result = await analyzeVault(root, {
      semantic: true,
      semanticThreshold: 0.9,
      embedder,
      generatedAt: '2026-09-09T00:00:00.000Z',
    });
    const semantic = result.plan.actions.filter((action) => action.action_type === 'semantic-duplicate');

    expect(embedder).toHaveBeenCalledTimes(4);
    expect(semantic).toHaveLength(2);
    expect(semantic[0]).toMatchObject({
      source: 'semantic',
      review_required: true,
      risk: 'high',
      decision: 'pending',
    });
    const successorIds = semantic.map((action) =>
      action.mutation.kind === 'supersede' ? action.mutation.successor_id : 'manual',
    );
    expect(new Set(successorIds).size).toBe(1);
  });

  it('orders lifecycle changes after prerequisite schema upgrades', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'legacy-a', 'The service uses PostgreSQL.', { schema_version: 1 });
    await writeMemory(root, 'legacy-b', 'The service uses PostgreSQL.', { schema_version: 1 });

    const result = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
    });
    const upgrades = result.plan.actions.filter((action) => action.action_type === 'schema-upgrade');
    const duplicate = result.plan.actions.find((action) => action.action_type === 'exact-duplicate');

    expect(upgrades).toHaveLength(2);
    expect(duplicate?.depends_on).toEqual(upgrades.map((action) => action.action_id).sort());
  });

  it('reports scope, tags, summaries, staleness, compound content, long coverage, and sensitive content', async () => {
    const root = await makeRoot();
    const old = '2020-01-01T00:00:00.000Z';
    // An earlier memory in the same scope sharing tags, so the temporal-change
    // prose in `signals` has a plausible predecessor to link to.
    await writeMemory(
      root,
      'sqlite-project-persistence',
      'This project stored local persistence in SQLite.',
      {
        project: '/Users/person/dev/Nexus',
        canonical_project_id: '',
        tags: [' Project Notes ', 'project_notes', 'Misc'],
        created: '2019-01-01T00:00:00.000Z',
        observed_at: '2019-01-01T00:00:00.000Z',
      },
      join('projects', 'nexus', 'context'),
    );
    await writeMemory(
      root,
      'signals',
      [
        'Previously this project used SQLite. It now uses Postgres.',
        '- API key: super-secret-value',
        '- Database migration is complete.',
        '- Deployment migration is complete.',
        '',
        `DATABASE MIGRATION: ${'Tail content. '.repeat(140)}`,
        '',
        `DEPLOYMENT MIGRATION: ${'More content. '.repeat(140)}`,
        '',
        `OBSERVABILITY NOTES: ${'Extra content. '.repeat(140)}`,
      ].join('\n'),
      {
        project: '/Users/person/dev/Nexus',
        canonical_project_id: '',
        tags: [' Project Notes ', 'project_notes', 'Misc'],
        summary: undefined,
        weight: 0.2,
        access_count: 12,
        last_accessed: old,
      },
      join('projects', 'nexus', 'context'),
    );
    await writeMemory(root, 'misplaced', 'This preference file is physically misplaced.', {
      type: 'preference',
    });
    await writeMemory(root, 'taggy', 'A memory with tags needing cleanup.', {
      tags: [' Project Notes ', 'project_notes'],
    });
    await writeMemory(root, 'summaryless', 'A schema-v2 memory missing its explicit summary.', {
      summary: undefined,
    });

    const result = await analyzeVault(root, {
      semantic: false,
      nowMs: Date.parse('2026-09-09T00:00:00.000Z'),
      generatedAt: '2026-09-09T00:00:00.000Z',
    });
    const types = new Set(result.plan.actions.map((action) => action.action_type));

    for (const expected of [
      'scope-normalization',
      'tag-normalization',
      'missing-summary',
      'stale-memory',
      'prose-supersession',
      'compound-memory',
      'sensitive-content',
    ]) {
      expect(types.has(expected as any), `missing ${expected}`).toBe(true);
    }
    const sensitive = result.plan.actions.find((action) => action.action_type === 'sensitive-content');
    expect(sensitive?.after.signals).toMatchObject({ sensitivity: 'restricted', injection_policy: 'never' });
    expect(types.has('long-memory')).toBe(false);
  });

  it('forces all externally supplied LLM suggestions into manual human review', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'candidate', 'A long enough memory to review for scope.');
    const result = await analyzeVault(root, {
      semantic: false,
      generatedAt: '2026-09-09T00:00:00.000Z',
      llmSuggestions: [{
        action_type: 'scope-normalization',
        memory_ids: ['candidate'],
        confidence: 0.97,
        evidence: ['model reasoning'],
        explanation: 'This may belong to another project.',
        instructions: 'Ask the user which project owns it.',
      }],
    });
    const action = result.plan.actions.find((candidate) => candidate.source === 'llm');
    expect(action).toMatchObject({ review_required: true, risk: 'high', decision: 'pending' });
    expect(action?.mutation.kind).toBe('manual');
  });

  it('does not propose a compound split for a well-formed short preference', async () => {
    const root = await makeRoot();
    // The house "Why: / How to apply:" convention is a bullet list, and used to
    // trip the old `length > 240 && bullets >= 3` rule.
    await writeMemory(
      root,
      'atomic-commits',
      [
        'Write commit messages scoped to the single atomic change being made.',
        '',
        'Why: Broad commit messages lose the why behind each individual change.',
        '',
        'How to apply: Each commit describes exactly the one thing it does.',
        '- refactor(docs-tool): remove unused isEnglish helper',
        '- feat(docs-tool): drop non-english result when an english counterpart exists',
        '- refactor(docs-tool): replace sourceUrls ArrayList with LinkedHashSet',
        '- NOT: feat(docs-tool): deduplicate multilingual results (too broad)',
      ].join('\n'),
      { type: 'preference' },
      join('global', 'preferences'),
    );

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });

    expect(result.plan.actions.some((action) => action.action_type === 'compound-memory')).toBe(false);
  });

  it('proposes a compound split only for long, multi-section records', async () => {
    const root = await makeRoot();
    await writeMemory(
      root,
      'sectioned',
      [
        `=== ROOT CAUSE ===\n${'Detail sentence. '.repeat(130)}`,
        `=== HARD CONSTRAINT ===\n${'Other detail. '.repeat(130)}`,
        `=== ARCHAEOLOGY ===\n${'More detail. '.repeat(130)}`,
      ].join('\n\n'),
    );

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });
    const action = result.plan.actions.find((item) => item.action_type === 'compound-memory');

    expect(action).toBeDefined();
    expect(action?.mutation.kind).toBe('manual');
    expect(action?.evidence.some((line) => line.startsWith('section_count='))).toBe(true);
  });

  it('skips compound and supersession proposals for non-active records', async () => {
    const root = await makeRoot();
    await writeMemory(
      root,
      'retired',
      [
        'This approach replaces the previous one and is no longer current.',
        `=== FIRST SECTION ===\n${'Detail sentence. '.repeat(130)}`,
        `=== SECOND SECTION ===\n${'Other detail. '.repeat(130)}`,
        `=== THIRD SECTION ===\n${'More detail. '.repeat(130)}`,
      ].join('\n\n'),
      { status: 'archived' },
    );

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });
    const types = new Set(result.plan.actions.map((action) => action.action_type));

    expect(types.has('compound-memory')).toBe(false);
    expect(types.has('prose-supersession')).toBe(false);
  });

  it('stays silent on temporal-change prose when no predecessor exists', async () => {
    const root = await makeRoot();
    // "--replace" and "Replace with" are the real-world false positives: the
    // prose is self-describing, and nothing in the corpus is being superseded.
    await writeMemory(
      root,
      'lonely-change',
      'The container runs with --replace so a new connection replaces any stale named instance.',
    );

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });

    expect(result.plan.actions.some((action) => action.action_type === 'prose-supersession')).toBe(false);
  });

  it('names the candidate predecessor when one plausibly exists', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'deployment-pipeline-jenkins', 'The deployment pipeline runs on Jenkins.', {
      tags: ['deploy', 'tooling'],
      created: '2019-01-01T00:00:00.000Z',
      observed_at: '2019-01-01T00:00:00.000Z',
    });
    await writeMemory(
      root,
      'deployment-pipeline-actions',
      'The deployment pipeline no longer uses Jenkins. It now runs on GitHub Actions.',
      { tags: ['deploy', 'tooling'] },
    );

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });
    const action = result.plan.actions.find((item) => item.action_type === 'prose-supersession');

    expect(action?.memory_ids).toEqual(['deployment-pipeline-actions']);
    expect(action?.evidence).toContain('candidate_predecessor=deployment-pipeline-jenkins');
  });

  it('does not re-propose supersession once the link is already encoded', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'deployment-pipeline-jenkins', 'The deployment pipeline runs on Jenkins.', {
      tags: ['deploy', 'tooling'],
      created: '2019-01-01T00:00:00.000Z',
      observed_at: '2019-01-01T00:00:00.000Z',
      status: 'superseded',
    });
    await writeMemory(
      root,
      'deployment-pipeline-actions',
      'The deployment pipeline no longer uses Jenkins. It now runs on GitHub Actions.',
      { tags: ['deploy', 'tooling'], supersedes: ['deployment-pipeline-jenkins'] },
    );

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });

    expect(result.plan.actions.some((action) => action.action_type === 'prose-supersession')).toBe(false);
  });

  it('counts headings, rule dividers, and caps labels as topical sections', () => {
    expect(compoundStructure('## One\n\n## Two').sectionCount).toBe(2);
    expect(compoundStructure('=== ONE ===\n=== TWO ===').sectionCount).toBe(2);
    expect(compoundStructure('STORAGE DECISION: keep it\nHARD CONSTRAINT: avoid it').sectionCount).toBe(2);
    expect(compoundStructure('- a\n- b\nPlain prose line.').sectionCount).toBe(0);
    expect(compoundStructure(`${'x'.repeat(250)}\n\n${'y'.repeat(250)}`).paragraphCount).toBe(2);
  });

  it('treats "used to" as lineage only in its habitual-past sense', async () => {
    const root = await makeRoot();
    const scopeMate = {
      tags: ['metrics', 'count'],
      created: '2019-01-01T00:00:00.000Z',
      observed_at: '2019-01-01T00:00:00.000Z',
    };
    await writeMemory(root, 'order-count-metric', 'The order count metric is governed.', scopeMate);
    await writeMemory(
      root,
      'order-count-example',
      'Metrics: order count metric (COUNT, used to illustrate Metric vs Card). The order count metric is used to compute totals.',
      { tags: ['metrics', 'count'] },
    );

    const purposeOnly = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });
    expect(purposeOnly.plan.actions.some((action) => action.action_type === 'prose-supersession')).toBe(false);

    await writeMemory(root, 'order-count-example', 'We used to compute the order count metric in mako.', {
      tags: ['metrics', 'count'],
    });
    const habitual = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });
    expect(habitual.plan.actions.find((action) => action.action_type === 'prose-supersession')?.evidence)
      .toContain('candidate_predecessor=order-count-metric');
  });

  it('does not read an option list of verbs as supersession', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'confidence-prune-lifecycle', 'Confidence controls the prune horizon for low-confidence memories.', {
      tags: ['confidence', 'prune', 'lifecycle'],
      created: '2019-01-01T00:00:00.000Z',
      observed_at: '2019-01-01T00:00:00.000Z',
    });
    await writeMemory(
      root,
      'elicitation-support',
      'Possible uses are a near-duplicate save prompt (merge, supersede, or save as new), and confirmation for low-confidence prune decisions.',
      { tags: ['confidence', 'prune', 'lifecycle'] },
    );

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });
    expect(result.plan.actions.some((action) => action.action_type === 'prose-supersession')).toBe(false);
  });

  it('keeps dots in version-like and dotted tags as hyphens instead of deleting them', async () => {
    const root = await makeRoot();
    await writeMemory(root, 'dotted-tags', 'A memory with dotted tags.', { tags: ['3.0.0', 'example.js'] });

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });
    const action = result.plan.actions.find((item) => item.action_type === 'tag-normalization');
    expect((action?.mutation as { patch: { tags: string[] } }).patch.tags).toEqual(['3-0-0', 'example-js']);
  });

  it('ignores mechanical uses of the trigger word even when a scope-mate exists', async () => {
    const root = await makeRoot();
    // Real corpus false positives: the word describes behaviour, not lineage.
    await writeMemory(root, 'mulligan-simulator', 'The mulligan simulator draws an opening hand.', {
      tags: ['mulligan', 'simulator'],
      created: '2019-01-01T00:00:00.000Z',
      observed_at: '2019-01-01T00:00:00.000Z',
    });
    await writeMemory(
      root,
      'mulligan-simulator-limits',
      'The mulligan simulator independently replaces up to three Atlas cards per pile.',
      { tags: ['mulligan', 'simulator'] },
    );

    const result = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z' });

    expect(result.plan.actions.some((action) => action.action_type === 'prose-supersession')).toBe(false);
  });
});
