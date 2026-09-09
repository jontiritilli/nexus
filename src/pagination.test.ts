import { describe, expect, it } from 'vitest';
import { paginateByCreated } from './pagination.js';

const values = [
  { id: 'b', created: '2026-09-03T00:00:00.000Z' },
  { id: 'a', created: '2026-09-03T00:00:00.000Z' },
  { id: 'c', created: '2026-09-02T00:00:00.000Z' },
  { id: 'invalid', created: '' },
];

describe('paginateByCreated', () => {
  it('uses stable keyset pages with an ID tie-breaker', () => {
    const first = paginateByCreated(values, { kind: 'memory', scope: '{}', limit: 2 });
    const second = paginateByCreated(values, {
      kind: 'memory', scope: '{}', limit: 2, cursor: first.nextCursor,
    });

    expect(first.items.map((value) => value.id)).toEqual(['a', 'b']);
    expect(second.items.map((value) => value.id)).toEqual(['c', 'invalid']);
    expect(first.total).toBe(4);
    expect(second.nextCursor).toBeUndefined();
  });

  it('does not repeat records when a newer record arrives between pages', () => {
    const first = paginateByCreated(values, { kind: 'memory', scope: '{}', limit: 2 });
    const withNewer = [
      { id: 'new', created: '2026-09-04T00:00:00.000Z' },
      ...values,
    ];
    const second = paginateByCreated(withNewer, {
      kind: 'memory', scope: '{}', limit: 10, cursor: first.nextCursor,
    });

    expect(second.items.map((value) => value.id)).toEqual(['c', 'invalid']);
  });

  it('rejects malformed and cross-filter cursors', () => {
    expect(() => paginateByCreated(values, {
      kind: 'memory', scope: '{}', limit: 2, cursor: 'not-a-cursor',
    })).toThrow(/invalid pagination cursor/i);

    const first = paginateByCreated(values, { kind: 'memory', scope: '{}', limit: 2 });
    expect(() => paginateByCreated(values, {
      kind: 'episode', scope: '{}', limit: 2, cursor: first.nextCursor,
    })).toThrow(/does not match/i);
  });
});
