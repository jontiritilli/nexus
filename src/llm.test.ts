import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoist the mocks so they're available when the vi.mock factories run.
// ctorOptions records what callClaude passed to `new Anthropic(...)`.
const { mockCreate, ctorOptions, mockResolveAuth } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  ctorOptions: [] as any[],
  mockResolveAuth: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: mockCreate };
    constructor(opts?: unknown) {
      ctorOptions.push(opts);
    }
  },
}));

// Mock auth so these tests never read the real ~/.nexus/auth.json or the
// developer's environment credentials.
vi.mock('./auth.js', () => ({
  resolveAuth: mockResolveAuth,
  authHint: () => 'run `nexus auth login`',
}));

const API_KEY_AUTH = {
  kind: 'apiKey' as const,
  value: 'sk-ant-api03-test',
  source: 'ANTHROPIC_API_KEY' as const,
};

// T2.1: callClaude returns text+usage on success, null on API error, surfaces stop_reason
describe('callClaude (T2.1)', () => {
  beforeEach(() => {
    mockCreate.mockReset();
    ctorOptions.length = 0;
    mockResolveAuth.mockReset();
    mockResolveAuth.mockResolvedValue(API_KEY_AUTH);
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

// T2.3: callClaude wires resolved credentials into the SDK client correctly
describe('callClaude credential wiring (T2.3)', () => {
  beforeEach(() => {
    mockCreate.mockReset();
    ctorOptions.length = 0;
    mockResolveAuth.mockReset();
    mockCreate.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 },
      stop_reason: 'end_turn',
    });
  });

  it('passes an API key as apiKey (x-api-key auth)', async () => {
    mockResolveAuth.mockResolvedValue(API_KEY_AUTH);

    const { callClaude } = await import('./llm.js');
    await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });

    expect(ctorOptions[0]).toEqual({ apiKey: 'sk-ant-api03-test' });
  });

  it('passes a subscription token as authToken (Bearer auth), not apiKey', async () => {
    mockResolveAuth.mockResolvedValue({
      kind: 'authToken',
      value: 'sk-ant-oat01-test',
      source: 'stored token',
    });

    const { callClaude } = await import('./llm.js');
    await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });

    // Sending an OAuth token as apiKey would 401 — it must go on authToken.
    expect(ctorOptions[0]).toEqual({ authToken: 'sk-ant-oat01-test' });
    expect(ctorOptions[0]).not.toHaveProperty('apiKey');
  });

  it('returns null without calling the API when no credentials resolve', async () => {
    mockResolveAuth.mockResolvedValue({ kind: 'none', source: 'none' });

    const { callClaude } = await import('./llm.js');
    const result = await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });

    expect(result).toBeNull();
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
