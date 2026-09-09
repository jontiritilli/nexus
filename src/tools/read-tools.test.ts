import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { invalidateCache } from '../vault.js';
import { getTool } from './get.js';
import { listTool } from './list.js';
import { episodeListTool } from './episode-list.js';

let root = '';
let previousVault: string | undefined;

afterEach(async () => {
  invalidateCache();
  if (previousVault === undefined) delete process.env.NEXUS_VAULT_PATH;
  else process.env.NEXUS_VAULT_PATH = previousVault;
  if (root) await rm(root, { recursive: true, force: true });
  root = '';
});

async function setupVault(): Promise<string> {
  root = await mkdtemp(join(tmpdir(), 'nexus-read-tools-'));
  previousVault = process.env.NEXUS_VAULT_PATH;
  process.env.NEXUS_VAULT_PATH = root;
  await mkdir(join(root, 'global', 'context'), { recursive: true });
  return root;
}

async function writeMemory(id: string, created: string): Promise<void> {
  await writeFile(join(root, 'global', 'context', `${id}.md`), matter.stringify('\nBody content', {
    schema_version: 2,
    id,
    title: `Title ${id}`,
    type: 'context',
    tier: 'global',
    project: '',
    canonical_project_id: '',
    tags: ['audit'],
    created,
    last_accessed: created,
    last_decayed: created,
    access_count: 3,
    confidence: 0.8,
    weight: 0.6,
    summary: `Summary ${id}`,
    status: 'active',
    supersedes: [],
    observed_at: created,
    evidence_refs: ['episode-1'],
    sensitivity: 'normal',
    injection_policy: 'automatic',
    source: 'manual',
  }), 'utf8');
}

function responseText(result: any): string {
  return result.content[0].text;
}

describe.sequential('MCP read tools', () => {
  it('paginates memories stably and includes complete audit metadata', async () => {
    await setupVault();
    await writeMemory('newer', '2026-09-03T00:00:00.000Z');
    await writeMemory('older', '2026-09-02T00:00:00.000Z');
    await mkdir(join(root, '_provenance'), { recursive: true });
    await writeFile(join(root, '_provenance', 'events.jsonl'), `${JSON.stringify({
      ts: '2026-09-04T00:00:00.000Z', memory_id: 'newer', event: 'edited', fields: ['summary'],
    })}\n`, 'utf8');

    const first = responseText(await listTool.handler({ limit: 1 }));
    const cursor = first.match(/Next cursor: (\S+)/)?.[1];
    expect(first).toContain('### newer');
    expect(first).toContain('Canonical project: none');
    expect(first).toContain('Access count: 3');
    expect(first).toContain('Provenance: 1 event; latest edited');
    expect(cursor).toBeTruthy();

    const second = responseText(await listTool.handler({ limit: 1, cursor }));
    expect(second).toContain('### older');
    expect(second).not.toContain('### newer');
    expect(second).toContain('End of results.');
  });

  it('returns full memory metadata without recording access', async () => {
    await setupVault();
    await writeMemory('detail', '2026-09-03T00:00:00.000Z');

    const text = responseText(await getTool.handler({ id: 'detail' }));

    expect(text).toContain('Valid from: none');
    expect(text).toContain('Last accessed: 2026-09-03T00:00:00.000Z');
    expect(text).toContain('Access count: 3');
    expect(text).toContain('Stale handling: retained:');
    invalidateCache();
    const after = responseText(await getTool.handler({ id: 'detail' }));
    expect(after).toContain('Access count: 3');
  });

  it('paginates episodes and returns linked memory IDs', async () => {
    await setupVault();
    const dir = join(root, 'episodes', '2026-09');
    await mkdir(dir, { recursive: true });
    for (const [id, created] of [
      ['newer-episode', '2026-09-04T00:00:00.000Z'],
      ['older-episode', '2026-09-03T00:00:00.000Z'],
    ]) {
      await writeFile(join(dir, `${id}.md`), matter.stringify('\nEpisode summary', {
        id, title: id, project: 'nexus', tags: ['p3'], created, memory_ids: ['memory-1'],
      }), 'utf8');
    }

    const first = responseText(await episodeListTool.handler({ project: 'nexus', limit: 1 }));
    const cursor = first.match(/Next cursor: (\S+)/)?.[1];
    expect(first).toContain('### newer-episode');
    expect(first).toContain('Memory IDs: memory-1');

    const second = responseText(await episodeListTool.handler({
      project: 'Nexus', limit: 1, cursor,
    }));
    expect(second).toContain('### older-episode');
  });
});
