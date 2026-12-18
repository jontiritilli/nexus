import { describe, expect, it } from 'vitest';
import {
  deterministicExtractionEpisodeId,
  deterministicExtractionMemoryId,
  validateExtractionPlan,
} from './extraction-actions.js';
import type { Memory } from './vault.js';

function memory(id: string, overrides: Partial<Memory> = {}): Memory {
  return {
    id,
    type: 'context',
    tier: 'project',
    project: 'nexus',
    tags: [],
    created: '2026-01-01T00:00:00Z',
    last_accessed: '2026-01-01T00:00:00Z',
    last_decayed: '2026-01-01T00:00:00Z',
    access_count: 0,
    confidence: 0.8,
    weight: 0.5,
    content: `Content for ${id}`,
    filePath: `/tmp/${id}.md`,
    schema_version: 2,
    canonical_project_id: 'nexus',
    summary: `Content for ${id}`,
    status: 'active',
    supersedes: [],
    observed_at: '2026-01-01T00:00:00Z',
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
    ...overrides,
  };
}

const context = {
  candidates: [memory('existing')],
  project: 'nexus',
  turnIds: ['turn-1', 'turn-2'],
  nowIso: '2026-09-08T12:00:00Z',
};

const draft = {
  content: 'A new durable fact.',
  type: 'context',
  title: 'new-fact',
  confidence: 0.8,
  tags: ['nexus'],
  evidence_refs: ['turn-2'],
};

describe('lifecycle-aware extraction validation', () => {
  it('validates create, update, supersede, and ignore before writes', () => {
    const result = validateExtractionPlan({
      actions: [
        { action: 'create', memory: draft },
        {
          action: 'update',
          id: 'existing',
          patch: { content: 'Clearer existing content.', evidence_refs: ['turn-1'] },
        },
        { action: 'ignore', reason: 'ephemeral detail' },
      ],
      episode: null,
    }, context);
    expect(result).toMatchObject({
      ok: true,
      collapsed: 0,
      actions: [
        { action: 'create', memory: { summary: 'A new durable fact.', observed_at: context.nowIso } },
        { action: 'update', id: 'existing' },
        { action: 'ignore' },
      ],
    });
  });

  it('validates a same-type replacement', () => {
    const result = validateExtractionPlan({
      actions: [{
        action: 'supersede',
        id: 'existing',
        replacement: { ...draft, content: 'The corrected durable fact.' },
      }],
      episode: null,
    }, context);
    expect(result).toMatchObject({ ok: true, actions: [{ action: 'supersede', id: 'existing' }] });
  });

  it('rejects ungrounded evidence and unavailable targets', () => {
    expect(validateExtractionPlan({
      actions: [{ action: 'create', memory: { ...draft, evidence_refs: ['other-turn'] } }],
    }, context)).toMatchObject({ ok: false, error: expect.stringContaining('evidence_refs') });
    expect(validateExtractionPlan({
      actions: [{ action: 'update', id: 'missing', patch: { content: 'x', evidence_refs: ['turn-1'] } }],
    }, context)).toMatchObject({ ok: false, error: expect.stringContaining('unavailable') });
  });

  it('rejects cross-project and duplicate targets before any action is accepted', () => {
    const other = memory('other', { project: 'other', canonical_project_id: 'other' });
    expect(validateExtractionPlan({
      actions: [{ action: 'update', id: 'other', patch: { content: 'x', evidence_refs: ['turn-1'] } }],
    }, { ...context, candidates: [...context.candidates, other] })).toMatchObject({ ok: false });
    expect(validateExtractionPlan({
      actions: [
        { action: 'update', id: 'existing', patch: { content: 'first', evidence_refs: ['turn-1'] } },
        { action: 'update', id: 'existing', patch: { content: 'second', evidence_refs: ['turn-2'] } },
      ],
    }, context)).toMatchObject({ ok: false, error: expect.stringContaining('more than once') });
  });

  it('collapses exact existing and same-batch creates', () => {
    const duplicateExisting = { ...draft, content: 'Content for existing' };
    const result = validateExtractionPlan({
      actions: [
        { action: 'create', memory: duplicateExisting },
        { action: 'create', memory: draft },
        { action: 'create', memory: { ...draft, title: 'same-again' } },
      ],
    }, context);
    expect(result).toMatchObject({ ok: true, collapsed: 2 });
    if (result.ok) expect(result.actions).toHaveLength(1);
  });

  it('prevents policy relaxation and sensitive automatic injection', () => {
    const restricted = memory('restricted', {
      sensitivity: 'restricted',
      injection_policy: 'on_request',
    });
    expect(validateExtractionPlan({
      actions: [{
        action: 'update',
        id: 'restricted',
        patch: { sensitivity: 'normal', evidence_refs: ['turn-1'], content: 'Changed.' },
      }],
    }, { ...context, candidates: [restricted] })).toMatchObject({
      ok: false,
      error: expect.stringContaining('reduce sensitivity'),
    });
    expect(validateExtractionPlan({
      actions: [{
        action: 'create',
        memory: { ...draft, sensitivity: 'confidential', injection_policy: 'automatic' },
      }],
    }, context)).toMatchObject({ ok: false, error: expect.stringContaining('cannot be automatically') });

    expect(validateExtractionPlan({
      actions: [{
        action: 'supersede',
        id: 'restricted',
        replacement: { ...draft, sensitivity: 'normal', injection_policy: 'automatic' },
      }],
    }, { ...context, candidates: [restricted] })).toMatchObject({
      ok: false,
      error: expect.stringContaining('reduces sensitivity'),
    });
  });

  it('preserves prior evidence, refreshes derived summaries, and rejects unsupported patches', () => {
    const evidenced = memory('existing', { evidence_refs: ['episode-old'] });
    const result = validateExtractionPlan({
      actions: [{
        action: 'update',
        id: 'existing',
        patch: { content: 'New first line.\nMore detail.', evidence_refs: ['turn-1'] },
      }],
    }, { ...context, candidates: [evidenced] });
    expect(result).toMatchObject({
      ok: true,
      actions: [{
        action: 'update',
        patch: {
          summary: 'New first line.',
          evidence_refs: ['episode-old', 'turn-1'],
        },
      }],
    });
    expect(validateExtractionPlan({
      actions: [{
        action: 'update',
        id: 'existing',
        patch: { status: 'archived', content: 'Changed.', evidence_refs: ['turn-1'] },
      }],
    }, context)).toMatchObject({
      ok: false,
      error: expect.stringContaining('cannot update status'),
    });
  });

  it('accepts the legacy create-only response during rollout', () => {
    const result = validateExtractionPlan({ memories: [draft], episode: null }, context);
    expect(result).toMatchObject({
      ok: true,
      actions: [{ action: 'create', memory: { evidence_refs: ['turn-2'] } }],
    });
  });
});

describe('derivation levels (E8)', () => {
  it('keeps known sources and downgrades under-supported generalizations', () => {
    const derivationContext = { ...context, candidates: [memory('existing'), memory('other')] };
    const result = validateExtractionPlan({
      actions: [
        { action: 'create', memory: { ...draft, content: 'Generalization A.', level: 'inductive', derived_from: ['existing', 'other', 'invented'] } },
        { action: 'create', memory: { ...draft, content: 'Generalization B.', level: 'inductive', derived_from: ['existing', 'invented'] } },
        { action: 'create', memory: { ...draft, content: 'Stated fact.', level: 'explicit' } },
        { action: 'create', memory: { ...draft, content: 'Unsupported.', level: 'inductive', derived_from: ['invented'] } },
      ],
      episode: null,
    }, derivationContext);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const drafts = result.actions.map((action) => (action.action === 'create' ? action.memory : null));
    expect(drafts.map((item) => [item?.level, item?.derived_from])).toEqual([
      ['inductive', ['existing', 'other']],
      ['deductive', ['existing']],
      ['explicit', undefined],
      [undefined, undefined],
    ]);
  });
});

describe('validated-use feedback (E1)', () => {
  const feedbackContext = { ...context, injectedIds: ['injected-a', 'injected-b', 'existing'] };

  it('accepts cited verdicts on injected memories and appends them after other actions', () => {
    const result = validateExtractionPlan({
      actions: [
        { action: 'feedback', id: 'injected-a', outcome: 'helpful', evidence_refs: ['turn-2'], reason: 'applied it' },
        { action: 'create', memory: draft },
        { action: 'feedback', id: 'injected-b', outcome: 'wrong', evidence_refs: ['turn:turn-1'] },
      ],
      episode: null,
    }, feedbackContext);

    expect(result).toMatchObject({
      ok: true,
      droppedFeedback: 0,
      actions: [
        { action: 'create' },
        { action: 'feedback', id: 'injected-a', outcome: 'helpful', evidence_refs: ['turn-2'], reason: 'applied it' },
        { action: 'feedback', id: 'injected-b', outcome: 'wrong', evidence_refs: ['turn-1'] },
      ],
    });
  });

  it('drops uncited, unknown, repeated, invalid, and conflicting verdicts without failing the plan', () => {
    const result = validateExtractionPlan({
      actions: [
        { action: 'feedback', id: 'injected-a', outcome: 'helpful', evidence_refs: [] },
        { action: 'feedback', id: 'injected-a', outcome: 'helpful', evidence_refs: ['not-a-turn'] },
        { action: 'feedback', id: 'never-injected', outcome: 'helpful', evidence_refs: ['turn-1'] },
        { action: 'feedback', id: 'injected-b', outcome: 'useful', evidence_refs: ['turn-1'] },
        { action: 'feedback', id: 'injected-b', outcome: 'stale', evidence_refs: ['turn-1'] },
        { action: 'feedback', id: 'injected-b', outcome: 'wrong', evidence_refs: ['turn-2'] },
        { action: 'update', id: 'existing', patch: { content: 'Clearer existing content.', evidence_refs: ['turn-1'] } },
        { action: 'feedback', id: 'existing', outcome: 'wrong', evidence_refs: ['turn-1'] },
      ],
      episode: null,
    }, feedbackContext);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.droppedFeedback).toBe(6);
    expect(result.actions.filter((action) => action.action === 'feedback')).toEqual([
      { action: 'feedback', id: 'injected-b', outcome: 'stale', evidence_refs: ['turn-1'] },
    ]);
  });

  it('accepts no feedback when nothing was injected', () => {
    const result = validateExtractionPlan({
      actions: [{ action: 'feedback', id: 'injected-a', outcome: 'helpful', evidence_refs: ['turn-1'] }],
      episode: null,
    }, context);
    expect(result).toMatchObject({ ok: true, actions: [], droppedFeedback: 1 });
  });
});

describe('deterministic extraction identity', () => {
  it('is stable for retries and differs across actions and cursors', () => {
    const first = deterministicExtractionMemoryId('transcript', 'cursor', 0, 'Content');
    expect(first).toBe(deterministicExtractionMemoryId('transcript', 'cursor', 0, ' Content '));
    expect(first).not.toBe(deterministicExtractionMemoryId('transcript', 'cursor', 1, 'Content'));
    expect(first).not.toBe(deterministicExtractionMemoryId('transcript', 'cursor-2', 0, 'Content'));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deterministicExtractionEpisodeId('transcript', 'cursor')).toBe(
      deterministicExtractionEpisodeId('transcript', 'cursor'),
    );
  });
});

describe('retract and restatement validation (N7)', () => {
  const retractContext = {
    ...context,
    candidates: [
      memory('existing', { content: 'Employer is Acme. Office is in Lisbon. Rotation is monthly.' }),
      memory('other', { content: 'Content for other' }),
    ],
    userTurnIds: ['turn-1'],
  };

  it('accepts a whole-record retraction and flags a cited user turn', () => {
    const result = validateExtractionPlan({
      actions: [{ action: 'retract', id: 'existing', reason: 'the user withdrew it', evidence_refs: ['turn-1'] }],
    }, retractContext);

    expect(result).toMatchObject({
      ok: true,
      actions: [{ action: 'retract', id: 'existing', reason: 'the user withdrew it', evidence_refs: ['turn-1'], user_stated: true }],
    });
  });

  it('marks model-only doubt as not user stated', () => {
    const result = validateExtractionPlan({
      actions: [{ action: 'retract', id: 'existing', reason: 'might be stale', evidence_refs: ['turn-2'] }],
    }, retractContext);

    expect(result).toMatchObject({ ok: true, actions: [{ action: 'retract', user_stated: false }] });
  });

  it('accepts a claim rewrite and a contradicting record', () => {
    const result = validateExtractionPlan({
      actions: [
        {
          action: 'retract', id: 'existing', reason: 'disputed claim', evidence_refs: ['turn-1'],
          claim: 'Office is in Lisbon.', content: 'Employer is Acme. Rotation is monthly.',
        },
      ],
    }, retractContext);
    expect(result).toMatchObject({ ok: true, actions: [{ content: 'Employer is Acme. Rotation is monthly.', claim: 'Office is in Lisbon.' }] });

    const contradicted = validateExtractionPlan({
      actions: [{ action: 'retract', id: 'existing', reason: 'conflict', evidence_refs: ['turn-1'], contradicted_by: 'other' }],
    }, retractContext);
    expect(contradicted).toMatchObject({ ok: true, actions: [{ contradicted_by: 'other' }] });
  });

  it.each([
    ['an unknown target', { id: 'ghost', reason: 'r', evidence_refs: ['turn-1'] }],
    ['no evidence', { id: 'existing', reason: 'r', evidence_refs: [] }],
    ['evidence outside this conversation', { id: 'existing', reason: 'r', evidence_refs: ['turn-9'] }],
    ['no reason', { id: 'existing', evidence_refs: ['turn-1'] }],
    ['a claim that is not in the memory', { id: 'existing', reason: 'r', evidence_refs: ['turn-1'], claim: 'Not there.', content: 'Something else.' }],
    ['a replacement that keeps the claim', { id: 'existing', reason: 'r', evidence_refs: ['turn-1'], claim: 'Office is in Lisbon.', content: 'Office is in Lisbon. Extra.' }],
    ['an unchanged replacement', { id: 'existing', reason: 'r', evidence_refs: ['turn-1'], content: 'Employer is Acme. Office is in Lisbon. Rotation is monthly.' }],
    ['an invented contradicting record', { id: 'existing', reason: 'r', evidence_refs: ['turn-1'], contradicted_by: 'invented' }],
    ['a self contradiction', { id: 'existing', reason: 'r', evidence_refs: ['turn-1'], contradicted_by: 'existing' }],
  ])('rejects a retraction with %s', (_name, action) => {
    expect(validateExtractionPlan({ actions: [{ action: 'retract', ...action }] }, retractContext).ok).toBe(false);
  });

  it('rejects a second action on the same memory', () => {
    const result = validateExtractionPlan({
      actions: [
        { action: 'retract', id: 'existing', reason: 'r', evidence_refs: ['turn-1'] },
        { action: 'update', id: 'existing', patch: { content: 'Changed.', evidence_refs: ['turn-1'] } },
      ],
    }, retractContext);
    expect(result.ok).toBe(false);
  });

  it('reports a create that exactly restates an existing candidate', () => {
    const result = validateExtractionPlan({
      actions: [{ action: 'create', memory: { ...draft, content: 'Content for other', evidence_refs: ['turn-2'] } }],
    }, retractContext);

    expect(result).toMatchObject({ ok: true, collapsed: 1, restated: [{ id: 'other', evidence_refs: ['turn-2'] }], actions: [] });
  });

  it('flags a user-stated update so a contested record can be confirmed', () => {
    const result = validateExtractionPlan({
      actions: [{ action: 'update', id: 'existing', patch: { confidence: 0.9, evidence_refs: ['turn-1'] } }],
    }, retractContext);
    expect(result).toMatchObject({ ok: true, actions: [{ action: 'update', user_stated: true }] });
  });
});
