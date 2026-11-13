import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCitationChecker, verifiedCitations } from './citations.js';
import { filterByCitations } from './context.js';
import { cleanCitations } from './memory-schema.js';
import type { Memory } from './vault.js';

let devRoot: string;

function memory(id: string, overrides: Partial<Memory> = {}): Memory {
  return {
    id,
    type: 'pattern',
    tier: 'project',
    project: 'demo-repo',
    tags: [],
    created: '2026-01-01T00:00:00Z',
    last_accessed: '2026-01-01T00:00:00Z',
    last_decayed: '2026-01-01T00:00:00Z',
    access_count: 0,
    confidence: 1,
    weight: 0.5,
    content: `Content for ${id}`,
    filePath: `/tmp/${id}.md`,
    schema_version: 2,
    canonical_project_id: 'demo-repo',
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

beforeEach(async () => {
  devRoot = await mkdtemp(join(tmpdir(), 'nexus-citations-'));
  // Directory names are matched by normalized project ID, as ~/dev is.
  await mkdir(join(devRoot, 'Demo-Repo', 'src'), { recursive: true });
  await writeFile(join(devRoot, 'Demo-Repo', 'src', 'audit.ts'), 'line one\nexport function fingerprintVault() {}\nline three\n');
});

afterEach(async () => {
  await rm(devRoot, { recursive: true, force: true });
});

describe('cleanCitations', () => {
  it('keeps well-formed citations and drops traversal, bad lines, duplicates, and overflow', () => {
    expect(cleanCitations([
      { file: 'src/a.ts', line_start: 3, line_end: 1, symbol: ' run ', commit: 'abc1234' },
      { file: 'src/a.ts', line_start: 3, symbol: 'run', commit: 'abc1234' },
      { file: '../escape.ts' },
      { file: '' },
      { file: 'src/b.ts', line_start: 0 },
      'src/c.ts',
      { file: 'src/d.ts' }, { file: 'src/e.ts' }, { file: 'src/f.ts' }, { file: 'src/g.ts' }, { file: 'src/h.ts' },
    ])).toEqual([
      { file: 'src/a.ts', line_start: 3, symbol: 'run', commit: 'abc1234' },
      { file: 'src/b.ts' },
      { file: 'src/d.ts' },
      { file: 'src/e.ts' },
      { file: 'src/f.ts' },
    ]);
  });
});

describe('createCitationChecker', () => {
  it('classifies citations against the project working tree', () => {
    const check = createCitationChecker({ devRoot });
    expect(check(memory('uncited'))).toEqual({ status: 'uncited', failures: [] });
    expect(check(memory('valid', {
      citations: [{ file: 'src/audit.ts', line_start: 2, symbol: 'fingerprintVault' }],
    })).status).toBe('valid');
    expect(check(memory('partial', {
      citations: [{ file: 'src/audit.ts' }, { file: 'src/removed.ts' }],
    }))).toEqual({ status: 'partial', failures: ['src/removed.ts: missing'] });
    expect(check(memory('invalid', {
      citations: [{ file: 'src/audit.ts', line_start: 99 }, { file: 'src/audit.ts', symbol: 'renamedFn' }],
    }))).toEqual({
      status: 'invalid',
      failures: ['src/audit.ts: has no line 99', 'src/audit.ts: no longer mentions renamedFn'],
    });
    expect(check(memory('unknown-project', {
      canonical_project_id: 'not-a-repo',
      citations: [{ file: 'src/audit.ts' }],
    })).status).toBe('unverifiable');
  });

  it('checks absolute paths for memories without a project', () => {
    const check = createCitationChecker({ devRoot });
    const absolute = join(devRoot, 'Demo-Repo', 'src', 'audit.ts');
    expect(check(memory('global', {
      tier: 'global',
      canonical_project_id: '',
      citations: [{ file: absolute }],
    })).status).toBe('valid');
    expect(check(memory('global-relative', {
      tier: 'global',
      canonical_project_id: '',
      citations: [{ file: 'src/audit.ts' }],
    })).status).toBe('unverifiable');
  });

  it('never auto-cites build output, logs, archives, or env files', async () => {
    const { isCitablePath } = await import('./citations.js');
    for (const path of ['dist/index.js', 'examples/app/.environment/.env.local', '.env', '~/.config/x/logs/error.log', 'out/a.zip', 'node_modules/x/index.js', 'pnpm-lock.lock']) {
      expect(isCitablePath(path), path).toBe(false);
    }
    for (const path of ['src/audit.ts', 'docs/plans/env-setup.md', '.github/workflows/test.yml', 'src/environment.ts']) {
      expect(isCitablePath(path), path).toBe(true);
    }
  });

  it('keeps only citations that resolve now', () => {
    const check = createCitationChecker({ devRoot });
    expect(verifiedCitations([
      { file: 'src/audit.ts', symbol: 'fingerprintVault' },
      { file: 'src/invented.ts' },
      { file: 'src/audit.ts', symbol: 'inventedSymbol' },
    ], 'demo-repo', check)).toEqual([{ file: 'src/audit.ts', symbol: 'fingerprintVault' }]);
  });
});

describe('filterByCitations', () => {
  it('withholds fully detached memories and marks partial drift, preserving order', () => {
    const check = createCitationChecker({ devRoot });
    const result = filterByCitations([
      memory('first'),
      memory('gone', { citations: [{ file: 'src/removed.ts' }] }),
      memory('drifted', { citations: [{ file: 'src/audit.ts' }, { file: 'src/removed.ts' }] }),
      memory('last', { citations: [{ file: 'src/audit.ts' }] }),
    ], check);
    expect(result.kept.map((item) => item.id)).toEqual(['first', 'drifted', 'last']);
    expect(result.blocked).toEqual(['gone']);
    expect([...result.drifted]).toEqual(['drifted']);
    expect([...result.validated]).toEqual(['last']);
  });
});
