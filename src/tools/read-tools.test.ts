import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import { getMemory, invalidateCache, listMemories } from '../vault.js';
import { rebuildIndex } from '../embeddings.js';
import { isMemoryVisible } from '../memory-schema.js';
import { findNearDuplicates } from '../near-duplicates.js';
import { recallTool } from './recall.js';
import { similarTool } from './similar.js';
import { getTool } from './get.js';
import { listTool } from './list.js';
import { episodeListTool } from './episode-list.js';

// Deterministic query embedding: every memory is indexed with the same vector,
// so visibility rules, not ranking, decide what comes back.
const embedState = vi.hoisted(() => ({ fail: false }));
vi.mock('../embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../embeddings.js')>();
  return {
    ...actual,
    embed: async () => {
      if (embedState.fail) throw new Error('embedder unavailable');
      return [1, 0];
    },
  };
});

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

async function writeMemory(
  id: string,
  created: string,
  overrides: Record<string, unknown> = {},
  body = 'Body content',
): Promise<void> {
  await writeFile(join(root, 'global', 'context', `${id}.md`), matter.stringify(`\n${body}`, {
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
    ...overrides,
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

  describe('compact search results', () => {
    const NOW = '2026-09-03T00:00:00.000Z';

    async function seedPersonalVault(): Promise<void> {
      await setupVault();
      await writeMemory('role', NOW, {
        title: 'Current role', summary: 'Staff engineer on the platform team',
        tags: ['role'], sensitivity: 'normal',
      }, 'ROLE_BODY_SENTINEL the role is staff engineer.');
      await writeMemory('health', NOW, {
        title: 'Health plan', summary: 'Chosen medical coverage',
        tags: ['benefits'], sensitivity: 'confidential', injection_policy: 'on_request',
      }, 'HEALTHCARE_SENTINEL plan detail for the role benefits.');
      await writeMemory('pay', NOW, {
        title: 'Compensation', summary: 'Pay structure overview',
        tags: ['benefits'], sensitivity: 'restricted', injection_policy: 'on_request',
      }, 'COMPENSATION_SENTINEL salary tied to the role.');
    }

    async function indexAll(): Promise<void> {
      invalidateCache();
      const all = await listMemories({ visibility: 'audit' });
      await rebuildIndex(root, all, async () => [1, 0]);
    }

    function ids(text: string): string[] {
      return [...text.matchAll(/^### (\S+)/gm)].map((match) => match[1]).sort();
    }

    it('returns compact hits by default and no body text', async () => {
      await seedPersonalVault();
      const text = responseText(await recallTool.handler({ query: 'role benefits', limit: 10 }));

      expect(ids(text)).toEqual(['health', 'pay', 'role']);
      expect(text).toContain('### role (context, weight: 0.6)');
      expect(text).toContain('Status: active | Sensitivity: normal');
      expect(text).toContain('Summary: Staff engineer on the platform team');
      expect(text).toContain('Tags: role');
      expect(text).toContain('get_memory');
      expect(text).not.toContain('_SENTINEL');
    });

    it('returns bodies only when include_content is true', async () => {
      await seedPersonalVault();
      const text = responseText(await recallTool.handler({
        query: 'role benefits', limit: 10, include_content: true,
      }));

      expect(text).toContain('ROLE_BODY_SENTINEL');
      expect(text).toContain('HEALTHCARE_SENTINEL');
      expect(text).toContain('COMPENSATION_SENTINEL');
    });

    it('a title lookup returns the role summary without other records text', async () => {
      await seedPersonalVault();
      const text = responseText(await recallTool.handler({ query: 'Current role', limit: 1 }));

      expect(text).toContain('### role');
      expect(text).toContain('Staff engineer on the platform team');
      expect(text).not.toMatch(/HEALTHCARE|COMPENSATION|Chosen medical|Pay structure/);
    });

    it('still applies the 0.5 confidence floor', async () => {
      await setupVault();
      await writeMemory('sure', NOW, { confidence: 0.5 }, 'floor probe');
      await writeMemory('unsure', NOW, { confidence: 0.49 }, 'floor probe');

      const text = responseText(await recallTool.handler({ query: 'floor probe', limit: 10 }));
      expect(ids(text)).toEqual(['sure']);

      await indexAll();
      const similar = responseText(await similarTool.handler({ query: 'floor probe', limit: 10 }));
      expect(ids(similar)).toEqual(['sure']);
    });

    it('similar_memories is compact by default and returns bodies on request', async () => {
      await seedPersonalVault();
      await indexAll();

      const compact = responseText(await similarTool.handler({ query: 'benefits', limit: 10 }));
      expect(ids(compact)).toEqual(['health', 'pay', 'role']);
      expect(compact).toMatch(/### role \(context, score: 1\.000\)/);
      expect(compact).toContain('Summary: Chosen medical coverage');
      expect(compact).toContain('get_memory');
      expect(compact).not.toContain('_SENTINEL');

      const full = responseText(await similarTool.handler({
        query: 'benefits', limit: 10, include_content: true,
      }));
      expect(full).toContain('HEALTHCARE_SENTINEL');
      expect(full).toContain('COMPENSATION_SENTINEL');
    });

    it('counts a similar_memories access only when a body is delivered', async () => {
      await setupVault();
      await writeMemory('counted', NOW, {}, 'access probe');
      await indexAll();
      const count = async (): Promise<number> => {
        invalidateCache();
        return (await getMemory('counted'))!.access_count;
      };

      await recallTool.handler({ query: 'access probe' });
      await similarTool.handler({ query: 'access probe' });
      expect(await count()).toBe(3);

      // Keyword search never counted accesses and still does not.
      await recallTool.handler({ query: 'access probe', include_content: true });
      expect(await count()).toBe(3);
      await similarTool.handler({ query: 'access probe', include_content: true });
      expect(await count()).toBe(4);

      await getTool.handler({ id: 'counted' });
      expect(await count()).toBe(4);
    });

    it('does not mention a person or personal data in tool descriptions', () => {
      for (const tool of [recallTool, similarTool]) {
        expect(tool.definition.description).toContain('get_memory');
        expect(tool.definition.description).toContain('include_content');
        expect(JSON.stringify(tool.definition)).not.toMatch(/jon|tiritilli|salary|health/i);
        expect(tool.definition.inputSchema.properties.include_content.type).toBe('boolean');
      }
    });

    it('applies identical scope and lifecycle rules across search, similar, list, get and near-duplicates', async () => {
      await setupVault();
      await writeMemory('visible', NOW, {}, 'shared probe');
      await writeMemory('personal', NOW, {
        sensitivity: 'personal', injection_policy: 'on_request',
      }, 'shared probe');
      await writeMemory('mine', NOW, {
        tier: 'project', project: 'nexus', canonical_project_id: 'nexus',
      }, 'shared probe');
      await writeMemory('elsewhere', NOW, {
        tier: 'project', project: 'other', canonical_project_id: 'other',
      }, 'shared probe');
      await writeMemory('archived', NOW, { status: 'archived' }, 'shared probe');
      await writeMemory('expired', NOW, { expires_at: '2026-01-02T00:00:00.000Z' }, 'shared probe');
      await writeMemory('future', NOW, { valid_from: '2999-01-01T00:00:00.000Z' }, 'shared probe');
      await writeMemory('unsure', NOW, { confidence: 0.3 }, 'shared probe');
      await indexAll();

      const everything = await listMemories({ visibility: 'audit' });
      const visible = everything.filter((m) => isMemoryVisible(m, 'request')).map((m) => m.id).sort();
      expect(visible).toEqual(['elsewhere', 'mine', 'personal', 'unsure', 'visible']);
      const aboveFloor = visible.filter((id) => id !== 'unsure');

      expect(ids(responseText(await recallTool.handler({ query: 'shared probe', limit: 25 })))).toEqual(aboveFloor);
      expect(ids(responseText(await similarTool.handler({ query: 'shared probe', limit: 25 })))).toEqual(aboveFloor);
      expect(ids(responseText(await listTool.handler({ limit: 100 })))).toEqual(visible);

      for (const id of everything.map((m) => m.id)) {
        const text = responseText(await getTool.handler({ id }));
        expect(text.startsWith(`## ${id}`)).toBe(visible.includes(id));
      }

      const near = await findNearDuplicates(
        { content: 'shared probe' }, 'nexus', { embed: async () => [1, 0] }, 25,
      );
      expect(near.map((hit) => hit.memory.id).sort()).toEqual(
        visible.filter((id) => id !== 'elsewhere'),
      );

      // Project filters agree across the tools that accept them.
      const scoped = ['mine'];
      expect(ids(responseText(await recallTool.handler({ query: 'shared probe', project: 'nexus' })))).toEqual(scoped);
      expect(ids(responseText(await similarTool.handler({ query: 'shared probe', project: 'nexus' })))).toEqual(scoped);
      expect(ids(responseText(await listTool.handler({ project: 'nexus' })))).toEqual(scoped);
    });

    it('rechecks duplicate suggestions after Markdown edits leave the index stale', async () => {
      await setupVault();
      for (const id of ['archived', 'expired', 'moved', 'valid']) {
        await writeMemory(id, NOW, {}, 'shared probe');
      }
      await indexAll();
      await writeMemory('archived', NOW, { status: 'archived' }, 'shared probe');
      await writeMemory('expired', NOW, { expires_at: NOW }, 'shared probe');
      await writeMemory('moved', NOW, {
        tier: 'project', project: 'other', canonical_project_id: 'other',
      }, 'shared probe');

      const matches = await findNearDuplicates({ content: 'shared probe' }, 'nexus');
      expect(matches.map(({ memory }) => memory.id)).toEqual(['valid']);
    });

    it('keeps memory bodies out of logs and error paths', async () => {
      await seedPersonalVault();
      await indexAll();
      const writes: string[] = [];
      const capture = (...parts: unknown[]) => { writes.push(parts.map(String).join(' ')); };
      const spies = [
        vi.spyOn(console, 'log').mockImplementation(capture),
        vi.spyOn(console, 'error').mockImplementation(capture),
        vi.spyOn(console, 'warn').mockImplementation(capture),
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => { writes.push(String(chunk)); return true; }),
      ];
      const outputs: string[] = [];
      try {
        outputs.push(responseText(await recallTool.handler({ query: 'role benefits' })));
        outputs.push(responseText(await similarTool.handler({ query: 'benefits' })));
        outputs.push(responseText(await getTool.handler({ id: 'missing' })));
        embedState.fail = true;
        const failed = await similarTool.handler({ query: 'benefits' });
        expect((failed as any).isError).toBe(true);
        outputs.push(responseText(failed));
        outputs.push(responseText(await recallTool.handler({ query: 'zzz-no-match' })));
      } finally {
        embedState.fail = false;
        for (const spy of spies) spy.mockRestore();
      }

      for (const text of [...writes, ...outputs]) {
        expect(text).not.toMatch(/_SENTINEL/);
      }
    });
  });
});
