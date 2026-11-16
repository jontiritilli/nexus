import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { analyzeVault } from './audit.js';
import { readAuditPlan, writeAuditPlan } from './audit-plan.js';
import { describeActionBody, walkAuditPlan, type WalkIo } from './audit-walk.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function write(root: string, id: string, content: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const path = join(root, 'global', 'context', `${id}.md`);
  await mkdir(join(root, 'global', 'context'), { recursive: true });
  const created = '2026-01-01T00:00:00.000Z';
  await writeFile(path, matter.stringify(`\n${content}`, {
    schema_version: 2, id, type: 'context', tier: 'global', project: '', canonical_project_id: '',
    tags: ['deploy', 'tooling'], created, last_accessed: created, last_decayed: created, last_validated: created,
    access_count: 0, confidence: 1, weight: 0.5, status: 'active', supersedes: [], observed_at: created,
    evidence_refs: [], sensitivity: 'normal', injection_policy: 'automatic', summary: content.slice(0, 120),
    ...overrides,
  }), 'utf-8');
}

/** A vault with one safe tag fix, one supersession to judge, and one finding that needs a hand edit. */
async function seededPlan(): Promise<{ root: string; path: string }> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-audit-walk-'));
  roots.push(root);
  await write(root, 'deployment-pipeline-jenkins', 'The deployment pipeline runs on Jenkins.', { created: '2019-01-01T00:00:00.000Z' });
  await write(root, 'deployment-pipeline-actions', 'The deployment pipeline no longer uses Jenkins. It now runs on GitHub Actions.');
  await write(root, 'tag-fix', 'A memory with untidy tags.', { tags: [' Project Notes ', 'project_notes'] });
  const section = (name: string) => `## ${name}\n\n${'Durable detail. '.repeat(190)}\n\n`;
  await write(root, 'compound', `${section('One')}${section('Two')}`);
  const analysis = await analyzeVault(root, { semantic: false, generatedAt: '2026-09-09T00:00:00.000Z', build: 'test-build' });
  const path = join(root, 'plans', 'audit.json');
  await writeAuditPlan(path, analysis.plan);
  return { root, path };
}

function scripted(answers: string[]): { io: WalkIo; shown: string[]; asked: string[] } {
  const shown: string[] = [];
  const asked: string[] = [];
  const queue = [...answers];
  return {
    shown,
    asked,
    io: {
      print: (line) => { shown.push(line); },
      ask: async (question) => {
        asked.push(question);
        const next = queue.shift();
        if (next === undefined) throw new Error(`Unexpected prompt: ${question}`);
        return next;
      },
    },
  };
}

const decisions = async (path: string) =>
  Object.fromEntries((await readAuditPlan(path)).actions.map((action) => [action.action_type, action.decision]));

describe('walkAuditPlan', () => {
  it('approves the safe batch and a judged supersession, and records both in a valid plan', async () => {
    const { path } = await seededPlan();
    const { io } = scripted(['y', 'a']);

    const result = await walkAuditPlan(path, io);

    expect(result).toMatchObject({ approved: 2, rejected: 0, skipped: 0, quit: false });
    const saved = await decisions(path);
    expect(saved['tag-normalization']).toBe('approved');
    expect(saved['prose-supersession']).toBe('approved');
    expect(saved['compound-memory']).toBe('pending');
  });

  it('never offers an action that needs a hand edit, and reports it instead', async () => {
    const { path } = await seededPlan();
    const { io, shown, asked } = scripted(['y', 'a']);

    const result = await walkAuditPlan(path, io);

    expect(result.manual.map((action) => action.action_type)).toEqual(['compound-memory']);
    expect(asked).toHaveLength(2);
    expect(shown.join('\n')).not.toContain('compound-memory');
  });

  it('shows the memories involved and the exact change before asking', async () => {
    const { path } = await seededPlan();
    const { io, shown } = scripted(['y', 'r']);

    await walkAuditPlan(path, io);

    const text = shown.join('\n');
    expect(text).toContain('older deployment-pipeline-jenkins');
    expect(text).toContain('newer deployment-pipeline-actions');
    expect(text).toContain('The deployment pipeline runs on Jenkins.');
    expect(text).toContain('status: "active" -> "superseded"');
    expect(text).toContain('tag-fix  tags:');
  });

  it('lets the safe changes be reviewed one by one, and records a rejection', async () => {
    const { path } = await seededPlan();
    const { io } = scripted(['review', 'reject', 'skip']);

    const result = await walkAuditPlan(path, io);

    expect(result).toMatchObject({ approved: 0, rejected: 1, skipped: 1 });
    const saved = await decisions(path);
    expect(saved['tag-normalization']).toBe('rejected');
    expect(saved['prose-supersession']).toBe('pending');
  });

  it('leaves the plan file untouched when everything is skipped', async () => {
    const { path } = await seededPlan();
    const before = JSON.stringify(await readAuditPlan(path));
    const { io } = scripted(['skip', 'skip']);

    const result = await walkAuditPlan(path, io);

    expect(result).toMatchObject({ approved: 0, rejected: 0, skipped: 2 });
    expect(JSON.stringify(await readAuditPlan(path))).toBe(before);
  });

  it('keeps earlier decisions when quitting midway and counts the rest as skipped', async () => {
    const { path } = await seededPlan();
    const { io } = scripted(['yes', 'quit']);

    const result = await walkAuditPlan(path, io);

    expect(result).toMatchObject({ approved: 1, quit: true, skipped: 1 });
    const saved = await decisions(path);
    expect(saved['tag-normalization']).toBe('approved');
    expect(saved['prose-supersession']).toBe('pending');
  });

  it('asks again on input it does not understand', async () => {
    const { path } = await seededPlan();
    const { io, shown } = scripted(['maybe', '', 'y', 'what', 'a']);

    const result = await walkAuditPlan(path, io);

    expect(result.approved).toBe(2);
    expect(shown.filter((line) => line.startsWith('Choose one of:'))).toHaveLength(3);
  });
});

describe('describeActionBody', () => {
  it('says what to do for a finding that needs a hand edit', async () => {
    const { path } = await seededPlan();
    const manual = (await readAuditPlan(path)).actions.find((action) => action.mutation.kind === 'manual');

    const text = describeActionBody(manual!).join('\n');

    expect(text).toContain('Next step:');
    expect(text).toContain('Needs a change you make by hand');
  });
});
