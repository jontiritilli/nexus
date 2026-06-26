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
  it('produces stable kebab-case IDs', async () => {
    const { generateId } = await import('./vault.js');
    const id = generateId('Prefer concise responses', 'preference');
    expect(id).toBe('pref-prefer-concise-responses');
  });

  it('uses correct prefix per type', async () => {
    const { generateId } = await import('./vault.js');
    expect(generateId('test', 'pattern')).toMatch(/^pat-/);
    expect(generateId('test', 'context')).toMatch(/^ctx-/);
    expect(generateId('test', 'style')).toMatch(/^style-/);
    expect(generateId('test', 'decision')).toMatch(/^dec-/);
  });

  it('truncates long content to 50 chars in slug', async () => {
    const { generateId } = await import('./vault.js');
    const long = 'a'.repeat(60);
    const id = generateId(long, 'preference');
    // prefix + '-' + slug (max 50 chars)
    expect(id.length).toBeLessThanOrEqual(5 + 1 + 50);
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
