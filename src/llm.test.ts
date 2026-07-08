import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoist the mock create fn so it's available when vi.mock's factory runs
const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: mockCreate };
  },
}));

// T2.1: callClaude returns text+usage on success, null on API error, surfaces stop_reason
describe('callClaude (T2.1)', () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it('returns text, usage, and stopReason on success', async () => {
    mockCreate.mockResolvedValue({
      content: [{ type: 'text', text: '  hello world  ' }],
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
      stop_reason: 'end_turn',
    });

    const { callClaude } = await import('./llm.js');
    const result = await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });

    expect(result).not.toBeNull();
    expect(result!.text).toBe('hello world');
    expect(result!.usage.inputTokens).toBe(10);
    expect(result!.usage.outputTokens).toBe(5);
    expect(result!.usage.cacheReadTokens).toBe(2);
    expect(result!.stopReason).toBe('end_turn');
  });

  it('returns null on API error', async () => {
    mockCreate.mockRejectedValue(new Error('network error'));

    const { callClaude } = await import('./llm.js');
    const result = await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });
    expect(result).toBeNull();
  });

  it('surfaces max_tokens stop reason', async () => {
    mockCreate.mockResolvedValue({
      content: [{ type: 'text', text: 'truncated' }],
      usage: { input_tokens: 100, output_tokens: 4096, cache_read_input_tokens: 0 },
      stop_reason: 'max_tokens',
    });

    const { callClaude } = await import('./llm.js');
    const result = await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });
    expect(result!.stopReason).toBe('max_tokens');
  });
});

// T2.2: reflect error message references ANTHROPIC_API_KEY, not the claude CLI
describe('reflect error message (T2.2)', () => {
  it('does not reference claude CLI in reflect source', async () => {
    const { readFile } = await import('fs/promises');
    const src = await readFile(new URL('./reflect.ts', import.meta.url).pathname, 'utf-8');
    expect(src).not.toContain('Is `claude` installed');
    expect(src).not.toContain('claude --version');
    expect(src).toContain('ANTHROPIC_API_KEY');
  });
});
