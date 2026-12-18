import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import matter from 'gray-matter';
import {
  CORROBORATION_MAX_EXTRA_SOURCES,
  CORROBORATION_STEP,
  corroborationBonus,
  corroborationCounts,
} from './corroboration.js';
import type { ProvenanceEvent } from './provenance.js';

const ev = (over: Partial<ProvenanceEvent> & { observer?: string; harness?: string }): ProvenanceEvent => ({
  ts: '2026-01-01T00:00:00.000Z',
  memory_id: 'm',
  event: 'created',
  ...over,
});

describe('corroborationCounts', () => {
  it('counts distinct sessions once each', () => {
    const counts = corroborationCounts([
      ev({ session_id: 's1' }),
      ev({ event: 'edited', session_id: 's1' }),
      ev({ event: 'edited', session_id: 's2' }),
    ]);
    expect(counts.get('m')).toBe(2);
  });

  it('falls back to the harness when an event has no session', () => {
    const counts = corroborationCounts([
      ev({ observer: 'codex:extract' }),
      ev({ event: 'edited', observer: 'codex:mcp' }),
      ev({ event: 'edited', harness: 'claude' }),
    ]);
    expect(counts.get('m')).toBe(2);
  });

  it('never counts retrieval, injection, feedback, or events without a source', () => {
    const counts = corroborationCounts([
      ev({ session_id: 's1' }),
      ev({ event: 'reinforced', session_id: 's2', from: 0.5, to: 0.55 }),
      ev({ event: 'feedback', outcome: 'helpful', session_id: 's3' }),
      ev({ event: 'edited' }),
    ]);
    expect(counts.get('m')).toBe(1);
  });

  it('gives a fixed, capped step per extra source', () => {
    expect(corroborationBonus(undefined)).toBe(0);
    expect(corroborationBonus(1)).toBe(0);
    expect(corroborationBonus(2)).toBeCloseTo(CORROBORATION_STEP);
    expect(corroborationBonus(50)).toBeCloseTo(CORROBORATION_STEP * CORROBORATION_MAX_EXTRA_SOURCES);
  });
});

async function withVault(fn: () => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-corroboration-test-'));
  const previous = process.env.NEXUS_VAULT_PATH;
  process.env.NEXUS_VAULT_PATH = root;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
    else process.env.NEXUS_VAULT_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
}

const base = { type: 'context' as const, content: 'Zircon pipeline deploys on Fridays', tags: ['zircon'] };

async function rank(opts: { visibility?: 'audit' } = {}): Promise<string[]> {
  const { searchMemories } = await import('./vault.js');
  return (await searchMemories('zircon', { limit: 10, ...opts })).map((m) => m.id);
}

describe('corroboration in ranking', () => {
  it('ranks a fact seen by two sessions above the same fact from one', async () => {
    await withVault(async () => {
      const { saveMemory, searchMemories } = await import('./vault.js');
      const { logEvent } = await import('./provenance.js');
      const root = process.env.NEXUS_VAULT_PATH!;
      await saveMemory({ ...base, id: 'solo', session_id: 's1', source: 'extract' });
      await saveMemory({ ...base, id: 'pair', session_id: 's1', source: 'extract' });
      expect((await rank()).sort()).toEqual(['pair', 'solo']);
      await logEvent(root, { ts: new Date().toISOString(), memory_id: 'pair', event: 'edited', session_id: 's2', source: 'extract' });
      expect((await rank())[0]).toBe('pair');
      const results = await searchMemories('zircon', { explain: true, limit: 10 });
      expect(results.find((m) => m.id === 'pair')!.scoreBreakdown?.confidenceMul).toBeCloseTo(1 + CORROBORATION_STEP);
      expect(results.find((m) => m.id === 'solo')!.scoreBreakdown?.confidenceMul).toBe(1);
    });
  });

  it('leaves ranking unchanged by repeat injection and by repeat events from one session', async () => {
    await withVault(async () => {
      const { saveMemory, searchMemories, touchMemory } = await import('./vault.js');
      const { logEvent } = await import('./provenance.js');
      const root = process.env.NEXUS_VAULT_PATH!;
      const a = await saveMemory({ ...base, id: 'a', session_id: 's1', source: 'extract' });
      await saveMemory({ ...base, id: 'b', session_id: 's1', source: 'extract' });
      const before = await searchMemories('zircon', { explain: true, limit: 10 });
      const mulBefore = before.find((m) => m.id === 'a')!.scoreBreakdown?.confidenceMul;
      for (let i = 0; i < 5; i++) await touchMemory(a, { validated: true });
      await logEvent(root, { ts: new Date().toISOString(), memory_id: 'a', event: 'reinforced', session_id: 's9', from: 0.5, to: 0.55 });
      await logEvent(root, { ts: new Date().toISOString(), memory_id: 'a', event: 'edited', session_id: 's1' });
      const after = await searchMemories('zircon', { explain: true, limit: 10 });
      expect(after.find((m) => m.id === 'a')!.scoreBreakdown?.confidenceMul).toBe(mulBefore);
      expect(mulBefore).toBe(1);
    });
  });
});

describe('ranking around feedback outcomes', () => {
  it('helpful raises the memory above an otherwise identical peer and refreshes last_validated', async () => {
    await withVault(async () => {
      const { saveMemory, applyFeedback } = await import('./vault.js');
      await saveMemory({ ...base, id: 'peer' });
      const target = await saveMemory({ ...base, id: 'target' });
      const validatedBefore = matter(await readFile(target.filePath, 'utf-8')).data.last_validated;
      await new Promise((r) => setTimeout(r, 5));
      expect((await rank()).sort()).toEqual(['peer', 'target']);
      await applyFeedback('target', 'helpful');
      expect((await rank())[0]).toBe('target');
      const validatedAfter = matter(await readFile(target.filePath, 'utf-8')).data.last_validated;
      expect(Date.parse(String(validatedAfter))).toBeGreaterThan(Date.parse(String(validatedBefore)));
    });
  });

  it('wrong lowers confidence and drops the memory below the peer, then out of automatic ranking', async () => {
    await withVault(async () => {
      const { saveMemory, applyFeedback } = await import('./vault.js');
      await saveMemory({ ...base, id: 'peer' });
      await saveMemory({ ...base, id: 'target' });
      await applyFeedback('target', 'wrong');
      expect(await rank()).toEqual(['peer']);
      expect(await rank({ visibility: 'audit' })).toEqual(['peer', 'target']);
    });
  });

  it('stale lowers confidence further and archives the memory out of ranking', async () => {
    await withVault(async () => {
      const { saveMemory, applyFeedback, searchMemories } = await import('./vault.js');
      await saveMemory({ ...base, id: 'peer' });
      await saveMemory({ ...base, id: 'target' });
      await applyFeedback('target', 'stale');
      expect(await rank()).toEqual(['peer']);
      const audit = await searchMemories('zircon', { visibility: 'audit', explain: true, limit: 10 });
      expect(audit.map((m) => m.id)).toEqual(['peer', 'target']);
      expect(audit.find((m) => m.id === 'target')!.scoreBreakdown?.confidenceMul).toBeCloseTo(0.7);
    });
  });

  it('a wrong verdict outweighs the corroboration step', async () => {
    await withVault(async () => {
      const { saveMemory, applyFeedback } = await import('./vault.js');
      const { logEvent } = await import('./provenance.js');
      await saveMemory({ ...base, id: 'peer' });
      await saveMemory({ ...base, id: 'target', session_id: 's1', source: 'extract' });
      await logEvent(process.env.NEXUS_VAULT_PATH!, { ts: new Date().toISOString(), memory_id: 'target', event: 'edited', session_id: 's2' });
      expect((await rank({ visibility: 'audit' }))[0]).toBe('target');
      await applyFeedback('target', 'wrong');
      expect((await rank({ visibility: 'audit' }))[0]).toBe('peer');
    });
  });

  it('decay lowers an unvalidated memory below a freshly validated peer', async () => {
    await withVault(async () => {
      const { saveMemory, decayAllMemories } = await import('./vault.js');
      await saveMemory({ ...base, id: 'peer' });
      const old = await saveMemory({ ...base, id: 'old' });
      const parsed = matter(await readFile(old.filePath, 'utf-8'));
      parsed.data.last_decayed = new Date(Date.now() - 60 * 86400000).toISOString();
      await writeFile(old.filePath, matter.stringify(parsed.content, parsed.data));
      const { invalidateCache } = await import('./vault.js');
      invalidateCache();
      await decayAllMemories();
      expect((await rank())[0]).toBe('peer');
    });
  });
});
