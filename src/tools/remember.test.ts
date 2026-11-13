import { describe, expect, it, vi, beforeEach } from 'vitest';

const { saveMemory, findNearDuplicates } = vi.hoisted(() => ({
  saveMemory: vi.fn(),
  findNearDuplicates: vi.fn(),
}));

vi.mock('../vault.js', () => ({ saveMemory }));
vi.mock('../near-duplicates.js', () => ({ findNearDuplicates, NEAR_DUPLICATE_THRESHOLD: 0.9 }));

const { rememberTool } = await import('./remember.js');

beforeEach(() => {
  saveMemory.mockReset();
  findNearDuplicates.mockReset();
});

describe('save_memory near-duplicate guard', () => {
  it('returns the matches instead of saving a near-duplicate', async () => {
    findNearDuplicates.mockResolvedValue([{
      memory: { id: 'existing-pnpm', type: 'preference', status: 'active', summary: 'Use pnpm.' },
      score: 0.97,
    }]);

    const result = await rememberTool.handler({ content: 'Use pnpm for packages.', type: 'preference', tier: 'project', project: 'nexus' });

    expect(findNearDuplicates).toHaveBeenCalledWith({ content: 'Use pnpm for packages.', tags: [] }, 'nexus');
    expect(saveMemory).not.toHaveBeenCalled();
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Not saved: 1 existing memory is nearly identical');
    expect(result.content[0].text).toContain('existing-pnpm (preference, similarity 0.970, active): Use pnpm.');
  });

  it('saves when no near-duplicate exists or allow_duplicate is set', async () => {
    findNearDuplicates.mockResolvedValue([]);
    saveMemory.mockResolvedValue({ id: 'new', type: 'preference', tier: 'global', project: '', status: 'active', sensitivity: 'normal', injection_policy: 'automatic', tags: [], filePath: '/tmp/new.md' });

    await rememberTool.handler({ content: 'Distinct fact.', type: 'preference' });
    await rememberTool.handler({ content: 'Forced fact.', type: 'preference', allow_duplicate: true });

    expect(findNearDuplicates).toHaveBeenCalledTimes(1);
    expect(saveMemory).toHaveBeenCalledTimes(2);
  });

  it('attributes saves to the connected MCP client', async () => {
    findNearDuplicates.mockResolvedValue([]);
    saveMemory.mockResolvedValue({ id: 'new', type: 'preference', tier: 'global', project: '', status: 'active', sensitivity: 'normal', injection_policy: 'automatic', tags: [], filePath: '/tmp/new.md' });
    await rememberTool.handler({ content: 'Distinct fact.', type: 'preference' }, { observer: 'codex:mcp' });
    expect(saveMemory.mock.calls[0][0]).toMatchObject({ observer: 'codex:mcp' });
  });

  it('reports guard rejections as tool errors', async () => {
    findNearDuplicates.mockResolvedValue([]);
    saveMemory.mockRejectedValue(new Error('Memory content rejected: contains GitHub token.'));

    const result = await rememberTool.handler({ content: 'secret', type: 'context' });
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0].text).toContain('Memory content rejected');
  });
});
