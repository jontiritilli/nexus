import { describe, it, expect } from 'vitest';
import {
  resolveConflict,
  reevaluateContested,
  trustRank,
  type ConflictRecord,
} from './conflict.js';

function rec(id: string, over: Partial<ConflictRecord> = {}): ConflictRecord {
  return {
    id,
    tier: 'global',
    project: '',
    level: 'explicit',
    observer: 'claude-code:extract',
    observed_at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

describe('trustRank', () => {
  it.each([
    ['mcp write', { observer: 'claude-code:mcp', level: 'inductive' as const }, 'user'],
    ['cli write', { observer: 'nexus:cli' }, 'user'],
    ['user later edited an extracted record', { observer: 'codex:extract', updated_by: 'codex:mcp' }, 'user'],
    ['extract explicit', { observer: 'codex:extract', level: 'explicit' as const }, 'explicit'],
    ['extract deductive', { level: 'deductive' as const }, 'deductive'],
    ['reflect inductive', { observer: 'nexus:reflect', level: 'inductive' as const }, 'inductive'],
    ['legacy manual, no observer', { observer: undefined, source: 'manual' as const, level: undefined }, 'user'],
    ['legacy with nothing', { observer: undefined, level: undefined }, 'unknown'],
  ])('%s', (_name, over, expected) => {
    expect(trustRank(rec('x', over))).toBe(expected);
  });
});

describe('resolveConflict precedence', () => {
  const user = rec('user', { observer: 'claude-code:mcp', level: undefined });
  const explicit = rec('explicit', { level: 'explicit' });
  const deductive = rec('deductive', { level: 'deductive' });
  const inductive = rec('inductive', { level: 'inductive' });
  const unknown = rec('unknown', { observer: undefined, level: undefined });

  it.each([
    ['user over explicit', user, explicit],
    ['explicit over deductive', explicit, deductive],
    ['deductive over inductive', deductive, inductive],
    ['inductive over unknown', inductive, unknown],
  ])('%s, in either argument order', (_name, high, low) => {
    for (const [a, b] of [[high, low], [low, high]]) {
      expect(resolveConflict(a, b)).toMatchObject({
        outcome: 'winner', winner: high.id, loser: low.id, step: 'trust',
      });
    }
  });

  it('trust beats recency: an older explicit record beats a newer inductive one', () => {
    const old = rec('old', { level: 'explicit', valid_from: '2020-01-01', observed_at: '2020-01-01' });
    const fresh = rec('fresh', { level: 'inductive', valid_from: '2026-01-01', observed_at: '2026-01-01' });
    expect(resolveConflict(fresh, old)).toMatchObject({ winner: 'old', step: 'trust' });
  });
});

describe('resolveConflict within a rank', () => {
  it('later valid_from wins (conflicting dates)', () => {
    const a = rec('a', { valid_from: '2024-01-01', observed_at: '2026-06-01' });
    const b = rec('b', { valid_from: '2025-01-01', observed_at: '2026-01-01' });
    expect(resolveConflict(a, b)).toMatchObject({ winner: 'b', loser: 'a', step: 'valid_from' });
    expect(resolveConflict(b, a)).toMatchObject({ winner: 'b', step: 'valid_from' });
  });

  it('same valid_from falls to later observed_at', () => {
    const a = rec('a', { valid_from: '2025-01-01', observed_at: '2026-02-01' });
    const b = rec('b', { valid_from: '2025-01-01', observed_at: '2026-01-01' });
    expect(resolveConflict(a, b)).toMatchObject({ winner: 'a', step: 'observed_at' });
  });

  it('valid_from on only one side is not comparable and falls to observed_at', () => {
    const a = rec('a', { valid_from: '2030-01-01', observed_at: '2026-01-01' });
    const b = rec('b', { observed_at: '2026-03-01' });
    expect(resolveConflict(a, b)).toMatchObject({ winner: 'b', step: 'observed_at' });
  });

  it('unparseable dates are treated as missing', () => {
    const a = rec('a', { valid_from: 'garbage', observed_at: '2026-05-01' });
    const b = rec('b', { valid_from: '2025-01-01', observed_at: '2026-01-01' });
    expect(resolveConflict(a, b)).toMatchObject({ winner: 'a', step: 'observed_at' });
  });

  it('same rank, same dates, different facts: contested with a reason (D6)', () => {
    const a = rec('a', { valid_from: '2025-01-01' });
    const b = rec('b', { valid_from: '2025-01-01' });
    const result = resolveConflict(a, b);
    expect(result).toMatchObject({ outcome: 'contested', ids: ['a', 'b'] });
    expect(result.outcome === 'contested' && result.reason).toMatch(/same trust rank \(explicit\)/);
  });

  it('same rank with no dates at all is contested', () => {
    const a = rec('a', { observed_at: '' });
    const b = rec('b', { observed_at: '' });
    expect(resolveConflict(a, b).outcome).toBe('contested');
  });

  it('two unknown-rank legacy records tie into contested, not a winner', () => {
    const a = rec('a', { observer: undefined, level: undefined });
    const b = rec('b', { observer: undefined, level: undefined });
    expect(resolveConflict(a, b).outcome).toBe('contested');
  });
});

describe('resolveConflict scope', () => {
  const global = rec('g', { level: 'explicit', observer: 'claude-code:mcp' });
  const project = rec('p', { tier: 'project', project: 'nexus', level: 'inductive', observer: 'codex:extract' });

  it('project overrides global even against a higher-trust global record', () => {
    for (const [a, b] of [[global, project], [project, global]]) {
      expect(resolveConflict(a, b)).toMatchObject({ outcome: 'scope_override', winner: 'p', loser: 'g' });
    }
  });

  it('records of two different projects never conflict', () => {
    const other = rec('q', { tier: 'project', project: 'other' });
    expect(resolveConflict(project, other).outcome).toBe('no_conflict');
  });

  it('two records in the same project resolve normally', () => {
    const peer = rec('p2', { tier: 'project', project: 'nexus', level: 'explicit' });
    expect(resolveConflict(project, peer)).toMatchObject({ outcome: 'winner', winner: 'p2' });
  });

  it('a record never conflicts with itself', () => {
    expect(resolveConflict(global, global).outcome).toBe('no_conflict');
  });
});

describe('reevaluateContested', () => {
  const contested = rec('c', { level: 'deductive', valid_from: '2025-01-01', observed_at: '2026-01-01T00:00:00Z' });

  it.each([
    ['newer higher-trust record resolves for the newer one',
      rec('n', { level: 'explicit', observed_at: '2026-02-01T00:00:00Z' }),
      { action: 'resolve', winner: 'n', loser: 'c' }],
    ['newer lower-trust record resolves for the contested one',
      rec('n', { level: 'inductive', observed_at: '2026-02-01T00:00:00Z' }),
      { action: 'resolve', winner: 'c', loser: 'n' }],
    ['newer same-rank record with a later valid_from resolves',
      rec('n', { level: 'deductive', valid_from: '2026-02-01', observed_at: '2026-02-01T00:00:00Z' }),
      { action: 'resolve', winner: 'n' }],
    ['newer same-rank record wins on observed_at',
      rec('n', { level: 'deductive', valid_from: '2025-01-01', observed_at: '2026-01-01T00:00:01Z' }),
      { action: 'resolve', winner: 'n' }],
    ['newer same-rank record with an earlier valid_from loses to the contested one',
      rec('n', { level: 'deductive', valid_from: '2020-01-01', observed_at: '2026-02-01T00:00:00Z' }),
      { action: 'resolve', winner: 'c' }],
    ['an older record is not new evidence',
      rec('n', { level: 'explicit', observed_at: '2025-01-01T00:00:00Z' }),
      { action: 'keep_contested' }],
    ['a newer project record overrides a contested global one',
      rec('n', { tier: 'project', project: 'x', observed_at: '2026-02-01T00:00:00Z' }),
      { action: 'resolve', winner: 'n' }],
  ])('%s', (_name, newer, expected) => {
    expect(reevaluateContested(contested, { kind: 'record', record: newer })).toMatchObject(expected);
  });

  it('a record with the same observed_at is not newer, so it is not evidence', () => {
    expect(reevaluateContested(contested, { kind: 'record', record: rec('n2', { observed_at: contested.observed_at }) }))
      .toMatchObject({ action: 'keep_contested' });
  });

  it('a newer record from a different project does not resolve a project-scoped contest', () => {
    const projectContested = rec('pc', { tier: 'project', project: 'a' });
    const elsewhere = rec('pn', { tier: 'project', project: 'b', observed_at: '2026-02-01T00:00:00Z' });
    expect(reevaluateContested(projectContested, { kind: 'record', record: elsewhere }).action).toBe('keep_contested');
  });

  it('the evidence cannot be the contested record itself', () => {
    expect(reevaluateContested(contested, { kind: 'record', record: contested }).action).toBe('keep_contested');
  });

  it('a user confirmation resolves in favor of the record', () => {
    expect(reevaluateContested(contested, { kind: 'statement', stance: 'confirm', by: 'user' }))
      .toMatchObject({ action: 'resolve', winner: 'c', loser: null });
  });

  it('a user retraction resolves against the record', () => {
    expect(reevaluateContested(contested, { kind: 'statement', stance: 'retract', by: 'user' }))
      .toMatchObject({ action: 'resolve', winner: null, loser: 'c' });
  });

  it.each(['confirm', 'retract'] as const)('a model %s alone keeps it contested (D1)', (stance) => {
    expect(reevaluateContested(contested, { kind: 'statement', stance, by: 'model' }).action).toBe('keep_contested');
  });
});
