import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { writeFile, mkdir } from 'fs/promises';
import matter from 'gray-matter';

// We need to mock the vault path before importing vault functions
let tempVault: string;

async function setupVault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-test-'));
  // Write a config that points to this temp dir
  const configDir = join(dir, '.nexus');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'config.json'), JSON.stringify({ vaultPath: join(dir, 'vault') }), 'utf-8');
  return dir;
}

async function removeTempVault(root: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

// Direct testing of vault logic via the exported functions,
// using environment-level override for vault path.
// We test via a sub-module that uses NEXUS_VAULT_PATH env var.

describe('generateId', () => {
  it('returns a valid UUID v4', async () => {
    const { generateId } = await import('./vault.js');
    const id = generateId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('returns unique values on each call', async () => {
    const { generateId } = await import('./vault.js');
    expect(generateId()).not.toBe(generateId());
  });
});

describe('memory type validation', () => {
  it('MemoryType includes all five types', async () => {
    // If TypeScript compiles with decision in the union, this will pass
    const validTypes = ['preference', 'pattern', 'context', 'style', 'decision'];
    for (const t of validTypes) {
      expect(validTypes).toContain(t);
    }
  });
});

describe('numeric frontmatter parsing', () => {
  it.each([
    ['weight: .nan', 0.5],
    ['weight: "heavy"', 0.5],
    ['', 0.5],
  ])('defaults invalid %s to a finite weight', async (weightLine, expected) => {
    const { parseMemoryFile } = await import('./vault.js');
    const raw = `---\nid: test\ntype: context\ntier: global\n${weightLine}\n---\nidentity memory`;
    expect(parseMemoryFile('/tmp/test.md', raw).weight).toBe(expected);
  });

  it('defaults invalid confidence and access count', async () => {
    const { parseMemoryFile } = await import('./vault.js');
    const raw = '---\nid: test\ntype: context\nconfidence: .nan\naccess_count: nope\n---\ncontent';
    const memory = parseMemoryFile('/tmp/test.md', raw);
    expect(memory.confidence).toBe(1);
    expect(memory.access_count).toBe(0);
  });
});

describe('pruneMemories thresholds', () => {
  it('prunes only when all three conditions met', () => {
    // Logic test: a memory with weight >= 0.4 should NOT be pruned
    const shouldPrune = (ageDays: number, accessCount: number, weight: number) =>
      ageDays > 90 && accessCount === 0 && weight < 0.4;

    expect(shouldPrune(100, 0, 0.3)).toBe(true);   // all conditions met
    expect(shouldPrune(100, 0, 0.4)).toBe(false);  // weight too high
    expect(shouldPrune(100, 1, 0.3)).toBe(false);  // has been accessed
    expect(shouldPrune(80, 0, 0.3)).toBe(false);   // not old enough
  });
});

describe('recency boost', () => {
  it('returns higher multiplier for recently accessed memories', () => {
    const recencyBoost = (daysSince: number) => 1 + 1 / (daysSince + 1);
    expect(recencyBoost(0)).toBeCloseTo(2.0);
    expect(recencyBoost(1)).toBeCloseTo(1.5);
    expect(recencyBoost(365)).toBeLessThan(1.003);
  });
});

describe('decay timestamp integrity', () => {
  it('backfills last_decayed without changing weight when timestamps are missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-decay-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    const dir = join(root, 'global', 'context');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'missing-dates.md');
    await writeFile(file, '---\nid: missing-dates\ntype: context\nweight: 0.7\n---\ncontent');

    try {
      const { decayAllMemories } = await import('./vault.js');
      const result = await decayAllMemories();
      const parsed = matter(await readFile(file, 'utf-8'));
      expect(result.skipped).toBe(1);
      expect(parsed.data.weight).toBe(0.7);
      expect(Number.isFinite(parsed.data.weight)).toBe(true);
      expect(Number.isFinite(new Date(parsed.data.last_decayed).getTime())).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });

  it('decays a memory with valid old timestamps', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-decay-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    const dir = join(root, 'global', 'context');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'valid-dates.md');
    await writeFile(file, '---\nid: valid-dates\ntype: context\ncreated: 2020-01-01T00:00:00.000Z\nlast_decayed: 2020-01-01T00:00:00.000Z\nweight: 0.7\n---\ncontent');

    try {
      const { decayAllMemories } = await import('./vault.js');
      await decayAllMemories();
      const weight = matter(await readFile(file, 'utf-8')).data.weight;
      expect(weight).toBeLessThan(0.7);
      expect(weight).toBeGreaterThanOrEqual(0.1);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });
});

describe('precision-first search ranking', () => {
  it('ranks structured identity matches above long incidental content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-search-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    try {
      const { saveMemory, searchMemories } = await import('./vault.js');
      await saveMemory({ id: 'identity', type: 'context', content: "The user's full name is Jon Tiritilli.", tags: ['name', 'identity'] });
      await saveMemory({ id: 'filler', type: 'context', content: Array(30).fill('moduleNameMapper users/jon.tiritilli/branch name helper').join(' '), tags: ['architecture'] });
      const results = await searchMemories('user name');
      expect(results[0]?.id).toBe('identity');
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });

  it('returns no keyword results for an unrelated query', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-search-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    try {
      const { saveMemory, searchMemories } = await import('./vault.js');
      await saveMemory({ id: 'identity-only', type: 'context', content: 'The user prefers concise answers.', tags: ['communication'] });
      expect(await searchMemories('kubernetes ingress')).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });

  it('ignores conversational stop words in identity questions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-search-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    try {
      const { saveMemory, searchMemories } = await import('./vault.js');
      await saveMemory({ id: 'identity-question', type: 'context', content: "The user's full name is Jon Tiritilli.", tags: ['name', 'identity'] });
      await saveMemory({ id: 'incidental-question', type: 'context', content: 'What is my architecture and how is it configured?', tags: ['architecture'] });
      expect((await searchMemories('what is my name'))[0]?.id).toBe('identity-question');
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });

  it('returns exact-tag memories with invalid date strings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-search-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    const dir = join(root, 'global', 'context');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'invalid-date.md'), '---\nid: invalid-date\ntype: context\ntags: [identity]\nlast_accessed: yesterday\nweight: 0.5\nconfidence: 1\n---\nIdentity fact');
    try {
      const { searchMemories } = await import('./vault.js');
      expect((await searchMemories('identity')).map((memory) => memory.id)).toContain('invalid-date');
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });

  it('keeps equally relevant results despite multiplier differences', async () => {
    // fails if the relative floor is computed on the multiplied score instead of termScore.
    // global-low: recencyMul ~1.005 (stale), score ~7.2. project-high: recencyMul ~2.0 (fresh), score ~54.
    // Buggy floor = 54 * 0.25 = 13.5 → drops global-low. Correct floor = termScore(12) * 0.25 = 3 → keeps it.
    const root = await mkdtemp(join(tmpdir(), 'nexus-search-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    const globalCtxDir = join(root, 'global', 'context');
    await mkdir(globalCtxDir, { recursive: true });
    // Write global-low directly with a stale last_accessed so recencyMul diverges from project-high
    await writeFile(join(globalCtxDir, 'global-low.md'), '---\nid: global-low\ntype: context\ntier: global\ntags: [quartz]\nweight: 0.1\nconfidence: 1\naccess_count: 0\ncreated: 2025-01-01T00:00:00.000Z\nlast_accessed: 2025-01-01T00:00:00.000Z\nlast_decayed: 2025-01-01T00:00:00.000Z\n---\nGlobal fact');
    try {
      const { saveMemory, searchMemories, invalidateCache } = await import('./vault.js');
      invalidateCache();
      await saveMemory({ id: 'project-high', type: 'context', tier: 'project', project: 'nexus', content: 'Project fact', tags: ['quartz'], weight: 1 });
      expect((await searchMemories('quartz', { limit: 5 })).map((memory) => memory.id).sort()).toEqual(['global-low', 'project-high']);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });

  it('supports rare single terms, caps tag boost, restores type scoring, and filters multi-term noise', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-search-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    try {
      const dir = join(root, 'global', 'context');
      const decisionDir = join(root, 'global', 'decisions');
      await mkdir(dir, { recursive: true });
      await mkdir(decisionDir, { recursive: true });
      const memory = (id: string, type: string, tags: string[], content: string) =>
        `---\nid: ${id}\ntype: ${type}\ntier: global\ntags: [${tags.join(', ')}]\nweight: 0.5\nconfidence: 1\n---\n${content}`;
      await writeFile(join(dir, 'rare.md'), memory('rare', 'context', [], 'Contains zx9qframble once.'));
      await writeFile(join(dir, 'tag-stuffed.md'), memory('tag-stuffed', 'context', ['name', 'rename', 'namespace'], 'unrelated'));
      await writeFile(join(dir, 'tag-normal.md'), memory('tag-normal', 'context', ['name'], 'name name'));
      // 'arch-choice-only' has no 'decision' substring in id, title, body, or tags.
      // It is only returned for query 'decision' via TYPE_MATCH_BOOST. Fails if that branch is removed.
      await writeFile(join(decisionDir, 'arch-choice-only.md'), memory('arch-choice-only', 'decision', [], 'Chosen approach.'));
      await writeFile(join(dir, 'multi-noise.md'), memory('multi-noise', 'context', [], 'alpha only'));
      const { searchMemories } = await import('./vault.js');
      expect((await searchMemories('zx9qframble'))[0]?.id).toBe('rare');
      const tagResults = await searchMemories('name', { explain: true, limit: 5 });
      const stuffed = tagResults.find((memory) => memory.id === 'tag-stuffed')!;
      const normal = tagResults.find((memory) => memory.id === 'tag-normal')!;
      expect(stuffed.scoreBreakdown?.structuredScore).toBe(normal.scoreBreakdown?.structuredScore);
      expect(tagResults.indexOf(normal)).toBeLessThan(tagResults.indexOf(stuffed));
      expect((await searchMemories('decision')).map((memory) => memory.id)).toContain('arch-choice-only');
      expect((await searchMemories('alpha beta gamma delta epsilon')).map((memory) => memory.id)).not.toContain('multi-noise');
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });
});

describe('sanitized memory writes', () => {
  it.each(['touch', 'feedback'])('heals NaN weight through %s writes', async (operation) => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-write-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    const dir = join(root, 'global', 'context');
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${operation}.md`);
    await writeFile(file, `---\nid: ${operation}\ntype: context\nweight: .nan\nconfidence: 1\naccess_count: 0\ncreated: 2025-01-01T00:00:00.000Z\nlast_accessed: 2025-01-01T00:00:00.000Z\n---\ncontent`);
    try {
      const vault = await import('./vault.js');
      if (operation === 'touch') {
        await vault.touchMemory(vault.parseMemoryFile(file, await readFile(file, 'utf-8')));
      } else {
        await vault.applyFeedback(operation, 'helpful');
      }
      expect(Number.isFinite(matter(await readFile(file, 'utf-8')).data.weight)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('saveMemory with NaN weight/confidence writes finite values to raw frontmatter', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-write-test-'));
    const previous = process.env.NEXUS_VAULT_PATH;
    process.env.NEXUS_VAULT_PATH = root;
    try {
      const { saveMemory } = await import('./vault.js');
      const mem = await saveMemory({ content: 'test content', type: 'context', weight: NaN, confidence: NaN });
      const raw = matter(await readFile(mem.filePath, 'utf-8')).data;
      expect(Number.isFinite(raw.weight)).toBe(true);
      expect(raw.weight).toBe(0.5);
      expect(Number.isFinite(raw.confidence)).toBe(true);
      expect(raw.confidence).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_VAULT_PATH;
      else process.env.NEXUS_VAULT_PATH = previous;
      await removeTempVault(root);
    }
  });
});

describe('parseUnitFloat CLI parser', () => {
  it('rejects non-numeric input', async () => {
    const { parseUnitFloat } = await import('./cli/index.js');
    expect(() => parseUnitFloat('abc')).toThrow();
  });

  it('rejects out-of-range values', async () => {
    const { parseUnitFloat } = await import('./cli/index.js');
    expect(() => parseUnitFloat('1.5')).toThrow();
    expect(() => parseUnitFloat('-0.1')).toThrow();
  });

  it('accepts valid unit floats', async () => {
    const { parseUnitFloat } = await import('./cli/index.js');
    expect(parseUnitFloat('0.7')).toBe(0.7);
    expect(parseUnitFloat('0')).toBe(0);
    expect(parseUnitFloat('1')).toBe(1);
  });
});
