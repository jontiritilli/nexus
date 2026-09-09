import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { analyzeVault } from './audit.js';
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
    await writeMemory(
      root,
      'signals',
      `Previously this project used SQLite. It now uses Postgres.\n- API key: super-secret-value\n- Database migration is complete.\n- Deployment migration is complete.\n${'Tail content. '.repeat(150)}`,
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
});
