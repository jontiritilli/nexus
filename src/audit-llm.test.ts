import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { requestLlmAuditSuggestions } from './audit-llm.js';
import { fingerprintVault } from './audit-plan.js';
import { callClaude } from './llm.js';
import { invalidateCache } from './vault.js';

const roots: string[] = [];

afterEach(async () => {
  invalidateCache();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('accepts only evidence-bound review suggestions and never changes the vault', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nexus-audit-llm-'));
  roots.push(root);
  const dir = join(root, 'global', 'context');
  await mkdir(dir, { recursive: true });
  const created = '2026-01-01T00:00:00.000Z';
  const metadata = {
    schema_version: 2,
    type: 'context',
    tier: 'global',
    project: '',
    canonical_project_id: '',
    tags: [],
    created,
    last_accessed: created,
    last_decayed: created,
    access_count: 0,
    confidence: 1,
    weight: 0.5,
    summary: 'Combined decisions',
    status: 'active',
    supersedes: [],
    observed_at: created,
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
  };
  await writeFile(join(dir, 'known.md'), matter.stringify('\nThis combines deployment and database decisions.', {
    ...metadata,
    id: 'known',
  }));
  await writeFile(join(dir, 'restricted.md'), matter.stringify('\nRestricted audit content must stay local.', {
    ...metadata,
    id: 'restricted',
    sensitivity: 'restricted',
    injection_policy: 'never',
  }));
  await writeFile(join(dir, 'excluded.md'), matter.stringify('\nPreflight-sensitive content must stay local.', {
    ...metadata,
    id: 'excluded',
  }));
  await writeFile(join(dir, 'detected-secret.md'), matter.stringify('\napi_key=super-secret-value', {
    ...metadata,
    id: 'detected-secret',
  }));
  const before = await fingerprintVault(root);
  const call = vi.fn(async (_options: Parameters<typeof callClaude>[0]) => ({
    text: JSON.stringify({
      suggestions: [
        {
          action_type: 'compound-memory',
          memory_ids: ['known'],
          confidence: 0.88,
          evidence: ['combines deployment and database decisions'],
          explanation: 'Two independent facts may be present.',
          instructions: 'Review and draft two atomic memories.',
        },
        {
          action_type: 'scope-normalization',
          memory_ids: ['invented'],
          confidence: 1,
          evidence: ['not real'],
          explanation: 'Invented reference.',
          instructions: 'Do something unsafe.',
        },
      ],
    }),
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 },
    stopReason: 'end_turn',
  }));

  const suggestions = await requestLlmAuditSuggestions(root, {
    call,
    excludeMemoryIds: ['excluded'],
  });

  expect(suggestions).toEqual([expect.objectContaining({
    action_type: 'compound-memory',
    memory_ids: ['known'],
  })]);
  expect(call).toHaveBeenCalledOnce();
  expect(call.mock.calls[0][0].prompt).toContain('known');
  expect(call.mock.calls[0][0].prompt).not.toContain('restricted');
  expect(call.mock.calls[0][0].prompt).not.toContain('excluded');
  expect(call.mock.calls[0][0].prompt).not.toContain('detected-secret');
  expect(call.mock.calls[0][0].prompt).not.toContain('super-secret-value');
  expect(await fingerprintVault(root)).toEqual(before);
});
