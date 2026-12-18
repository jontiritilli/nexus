import { createHash } from 'crypto';
import type { Memory } from './vault.js';

/**
 * Revision of the claim a memory makes (N7). It covers the fields that change
 * what the memory says or where it may be injected, and nothing that retrieval
 * touches (access counts, weights, decay), so a read never makes a proposal stale.
 */
export function memoryRevision(
  memory: Pick<
    Memory,
    'type' | 'tier' | 'canonical_project_id' | 'status' | 'content' | 'sensitivity' | 'injection_policy' | 'valid_from' | 'expires_at' | 'supersedes'
  >,
): string {
  return createHash('sha256')
    .update(JSON.stringify([
      memory.type ?? null,
      memory.tier ?? null,
      memory.canonical_project_id ?? null,
      memory.status ?? null,
      (memory.content ?? '').trim(),
      memory.sensitivity ?? null,
      memory.injection_policy ?? null,
      memory.valid_from ?? null,
      memory.expires_at ?? null,
      [...(memory.supersedes ?? [])].sort(),
    ]))
    .digest('hex')
    .slice(0, 16);
}

/** A proposal was made against a revision that no longer exists. The op is dropped, not retried. */
export class StaleRevisionError extends Error {
  readonly code = 'STALE_REVISION';
  constructor(readonly memoryId: string, readonly expected: string, readonly actual: string) {
    super(`Memory ${memoryId} changed since it was proposed (expected revision ${expected}, found ${actual}).`);
    this.name = 'StaleRevisionError';
  }
}

export function assertRevision(memory: Parameters<typeof memoryRevision>[0] & { id: string }, expected: string | undefined): void {
  if (expected === undefined) return;
  const actual = memoryRevision(memory);
  if (actual !== expected) throw new StaleRevisionError(memory.id, expected, actual);
}
