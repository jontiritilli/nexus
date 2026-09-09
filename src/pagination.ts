import { createHash } from 'node:crypto';

interface CursorPayload {
  v: 1;
  kind: string;
  scope: string;
  createdMs: number | null;
  id: string;
}

export interface CursorPage<T> {
  items: T[];
  total: number;
  nextCursor?: string;
}

function scopeHash(scope: string): string {
  return createHash('sha256').update(scope).digest('hex').slice(0, 16);
}

function createdMs(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareKeys(
  left: { id: string; created: string },
  right: { id: string; createdMs: number | null },
): number {
  const leftMs = createdMs(left.created);
  if (leftMs !== null && right.createdMs !== null && leftMs !== right.createdMs) {
    return right.createdMs - leftMs;
  }
  if (leftMs !== null && right.createdMs === null) return -1;
  if (leftMs === null && right.createdMs !== null) return 1;
  return left.id.localeCompare(right.id);
}

function decodeCursor(cursor: string): CursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as CursorPayload;
    if (
      parsed.v !== 1 ||
      typeof parsed.kind !== 'string' ||
      typeof parsed.scope !== 'string' ||
      (parsed.createdMs !== null && !Number.isFinite(parsed.createdMs)) ||
      typeof parsed.id !== 'string' ||
      !parsed.id
    ) {
      throw new Error('shape');
    }
    return parsed;
  } catch {
    throw new Error('Invalid pagination cursor. Start again without a cursor.');
  }
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/** Keyset pagination ordered by immutable creation time, then canonical ID. */
export function paginateByCreated<T extends { id: string; created: string }>(
  values: T[],
  options: { kind: string; scope: string; limit: number; cursor?: string },
): CursorPage<T> {
  if (!Number.isFinite(options.limit) || options.limit <= 0) {
    throw new Error('Page limit must be a positive number.');
  }
  const limit = Math.min(Math.floor(options.limit), 100);
  const expectedScope = scopeHash(options.scope);
  const cursor = options.cursor ? decodeCursor(options.cursor) : undefined;
  if (cursor && (cursor.kind !== options.kind || cursor.scope !== expectedScope)) {
    throw new Error('Pagination cursor does not match these filters. Start again without a cursor.');
  }

  const sorted = [...values].sort((left, right) => compareKeys(left, {
    id: right.id,
    createdMs: createdMs(right.created),
  }));
  const remaining = cursor
    ? sorted.filter((value) => compareKeys(value, cursor) > 0)
    : sorted;
  const items = remaining.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = last && remaining.length > items.length
    ? encodeCursor({
        v: 1,
        kind: options.kind,
        scope: expectedScope,
        createdMs: createdMs(last.created),
        id: last.id,
      })
    : undefined;
  return { items, total: sorted.length, ...(nextCursor ? { nextCursor } : {}) };
}
