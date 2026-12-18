import { describe, expect, it } from 'vitest';
import { overriddenByProject } from './scope-override.js';
import type { Memory } from './vault.js';

function memory(id: string, overrides: Partial<Memory> = {}): Memory {
  return {
    id,
    type: 'preference',
    tier: 'global',
    project: '',
    tags: [],
    created: '2026-01-01T00:00:00Z',
    last_accessed: '2026-01-01T00:00:00Z',
    last_decayed: '2026-01-01T00:00:00Z',
    access_count: 0,
    confidence: 1,
    weight: 0.5,
    content: id,
    filePath: `/tmp/${id}.md`,
    schema_version: 2,
    canonical_project_id: '',
    summary: id,
    status: 'active',
    supersedes: [],
    observed_at: '2026-01-01T00:00:00Z',
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
    ...overrides,
  };
}

const projectRecord = (id: string, title: string, overrides: Partial<Memory> = {}) =>
  memory(id, { tier: 'project', project: 'orbit', canonical_project_id: 'orbit', title, ...overrides });

describe('overriddenByProject (D4 project override)', () => {
  it('overrides the global record with the same type and title inside the project', () => {
    const result = overriddenByProject([
      memory('tabs', { title: 'Indentation' }),
      projectRecord('spaces', 'indentation'),
    ], 'orbit');
    expect([...result]).toEqual([['tabs', 'spaces']]);
  });

  it('leaves global records alone when the subject differs or there is no title', () => {
    const result = overriddenByProject([
      memory('a', { title: 'Editor' }),
      memory('b'),
      memory('c', { type: 'style', title: 'Indentation' }),
      projectRecord('spaces', 'Indentation'),
      projectRecord('untitled-project', ''),
    ], 'orbit');
    expect(result.size).toBe(0);
  });

  it('ignores project records of another project', () => {
    const result = overriddenByProject([
      memory('tabs', { title: 'Indentation' }),
      projectRecord('spaces', 'Indentation', { project: 'other', canonical_project_id: 'other' }),
    ], 'orbit');
    expect(result.size).toBe(0);
  });
});
