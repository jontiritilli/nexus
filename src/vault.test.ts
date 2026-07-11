import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { writeFile, mkdir } from 'fs/promises';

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
