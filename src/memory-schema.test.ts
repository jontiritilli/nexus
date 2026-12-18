import { describe, expect, it } from 'vitest';
import {
  LEGACY_NEVER,
  MEMORY_INJECTION_POLICIES,
  MEMORY_SCHEMA_VERSION,
  defaultInjectionPolicy,
  deriveMemorySummary,
  isInjectionPolicyRelaxation,
  isMemoryVisible,
  isSensitivityRelaxation,
  normalizeInjectionPolicy,
  resolveMemorySchema,
} from './memory-schema.js';

describe('memory schema v2 compatibility', () => {
  it('resolves a v1 memory without requiring a file rewrite', () => {
    expect(resolveMemorySchema({}, {
      content: '\n# Existing preference\nMore detail',
      project: 'Nexus',
      created: '2026-01-02T03:04:05Z',
    })).toEqual({
      schema_version: 1,
      canonical_project_id: 'nexus',
      summary: 'Existing preference',
      status: 'active',
      supersedes: [],
      observed_at: '2026-01-02T03:04:05Z',
      evidence_refs: [],
      sensitivity: 'normal',
      injection_policy: 'automatic',
    });
  });

  it('resolves every v2 lifecycle, sensitivity, and policy value', () => {
    const statuses = ['active', 'superseded', 'contested', 'archived'] as const;
    const sensitivities = ['normal', 'personal', 'confidential', 'restricted'] as const;
    const policies = ['automatic', 'on_request'] as const;
    for (const status of statuses) {
      for (const sensitivity of sensitivities) {
        for (const injectionPolicy of policies) {
          const resolved = resolveMemorySchema({
            schema_version: MEMORY_SCHEMA_VERSION,
            status,
            sensitivity,
            injection_policy: injectionPolicy,
          }, { content: 'Body', project: '', created: 'created' });
          expect(resolved).toMatchObject({ status, sensitivity, injection_policy: injectionPolicy });
        }
      }
    }
  });

  it('normalizes arrays and conservatively defaults invalid values', () => {
    const resolved = resolveMemorySchema({
      schema_version: 0,
      status: 'deleted',
      supersedes: ['one', 'one', '', 3],
      evidence_refs: ['ep-1', null, ' ep-1 ', 'turn-2'],
      sensitivity: 'secret',
      injection_policy: 'sometimes',
    }, { content: 'Fallback', project: '/Users/test/dev/My Project', created: 'created' });
    expect(resolved).toMatchObject({
      schema_version: 1,
      status: 'contested',
      supersedes: ['one'],
      evidence_refs: ['ep-1', 'turn-2'],
      sensitivity: 'restricted',
      injection_policy: 'on_request',
      canonical_project_id: 'my-project',
    });
  });

  it('uses restrictive defaults when new sensitive content omits a policy', () => {
    expect(defaultInjectionPolicy('normal')).toBe('automatic');
    expect(defaultInjectionPolicy('personal')).toBe('on_request');
    expect(defaultInjectionPolicy('confidential')).toBe('on_request');
    expect(defaultInjectionPolicy('restricted')).toBe('on_request');
  });

  it('retires never: it resolves to on_request and the enum excludes it', () => {
    expect(MEMORY_INJECTION_POLICIES).toEqual(['automatic', 'on_request']);
    expect(LEGACY_NEVER).toBe('never');
    expect(normalizeInjectionPolicy('never')).toBe('on_request');
    expect(normalizeInjectionPolicy('automatic')).toBe('automatic');
    const resolved = resolveMemorySchema(
      { schema_version: 2, sensitivity: 'restricted', injection_policy: 'never' },
      { content: 'Body', project: '', created: 'created' },
    );
    expect(resolved).toMatchObject({ sensitivity: 'restricted', injection_policy: 'on_request' });
  });

  it('derives a bounded summary from the first meaningful line', () => {
    expect(deriveMemorySummary('\n\n## A heading\nBody')).toBe('A heading');
    expect(deriveMemorySummary('123456', 4)).toBe('1234');
  });
});

describe('memory visibility policy', () => {
  const memory = {
    schema_version: 2,
    canonical_project_id: '',
    summary: 'Summary',
    status: 'active' as const,
    supersedes: [],
    observed_at: '2026-01-01',
    evidence_refs: [],
    sensitivity: 'normal' as const,
    injection_policy: 'automatic' as const,
  };

  it('excludes non-active memories from ordinary retrieval', () => {
    for (const status of ['superseded', 'contested', 'archived'] as const) {
      expect(isMemoryVisible({ ...memory, status }, 'automatic')).toBe(false);
      expect(isMemoryVisible({ ...memory, status }, 'request')).toBe(false);
      expect(isMemoryVisible({ ...memory, status }, 'human')).toBe(false);
      expect(isMemoryVisible({ ...memory, status }, 'audit')).toBe(true);
    }
  });

  it('enforces automatic, request, human, and audit policy boundaries', () => {
    const onRequest = { ...memory, injection_policy: 'on_request' as const };
    expect(isMemoryVisible(onRequest, 'automatic')).toBe(false);
    expect(isMemoryVisible(onRequest, 'request')).toBe(true);
    expect(isMemoryVisible(onRequest, 'human')).toBe(true);
    expect(isMemoryVisible(onRequest, 'audit')).toBe(true);
    expect(isMemoryVisible(memory, 'request')).toBe(true);
  });

  it('honors valid-from and expiry boundaries', () => {
    const now = Date.parse('2026-06-01T00:00:00Z');
    expect(isMemoryVisible({ ...memory, valid_from: '2026-07-01T00:00:00Z' }, 'request', now)).toBe(false);
    expect(isMemoryVisible({ ...memory, expires_at: '2026-05-01T00:00:00Z' }, 'request', now)).toBe(false);
    expect(isMemoryVisible({ ...memory, valid_from: 'invalid', expires_at: 'invalid' }, 'request', now)).toBe(false);
  });

  it('detects automatic policy relaxations', () => {
    expect(isSensitivityRelaxation('restricted', 'confidential')).toBe(true);
    expect(isSensitivityRelaxation('personal', 'restricted')).toBe(false);
    expect(isInjectionPolicyRelaxation('on_request', 'automatic')).toBe(true);
    expect(isInjectionPolicyRelaxation('automatic', 'on_request')).toBe(false);
    expect(isInjectionPolicyRelaxation('on_request', 'on_request')).toBe(false);
  });
});

describe('contested_reason', () => {
  const ctx = { content: 'x', project: '', created: '2026-01-01' };

  it('is read for contested records and is absent on legacy ones', () => {
    expect(resolveMemorySchema({ status: 'contested', contested_reason: ' same rank tie ' }, ctx).contested_reason)
      .toBe('same rank tie');
    expect(resolveMemorySchema({ status: 'contested' }, ctx).contested_reason).toBeUndefined();
  });

  it('is ignored once the record is no longer contested', () => {
    expect(resolveMemorySchema({ status: 'active', contested_reason: 'old' }, ctx).contested_reason).toBeUndefined();
  });
});
