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
  claudeCodeEnv: (name: string) => process.env[name]?.trim() || undefined,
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

  // Both credential fields must be passed explicitly, with the unused one null.
  // Omitting a field makes the SDK read it from ANTHROPIC_API_KEY /
  // ANTHROPIC_AUTH_TOKEN, which sends BOTH auth headers when both env vars are
  // set — silently defeating resolveAuth()'s precedence and leaking the second
  // credential. Verified against @anthropic-ai/sdk 0.110.0.
  it('passes an API key as apiKey and nulls authToken', async () => {
    mockResolveAuth.mockResolvedValue(API_KEY_AUTH);

    const { callClaude } = await import('./llm.js');
    await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });

    expect(ctorOptions[0]).toEqual({ apiKey: 'sk-ant-api03-test', authToken: null });
  });

  it('passes a subscription token as authToken and nulls apiKey', async () => {
    mockResolveAuth.mockResolvedValue({
      kind: 'authToken',
      value: 'sk-ant-oat01-test',
      source: 'stored token',
    });

    const { callClaude } = await import('./llm.js');
    await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });

    // Sending an OAuth token as apiKey would 401 — it must go on authToken,
    // and apiKey must be explicitly null rather than absent.
    expect(ctorOptions[0]).toEqual({ authToken: 'sk-ant-oat01-test', apiKey: null });
  });

  it('classifies a 401 as an auth failure, not a generic error', async () => {
    mockResolveAuth.mockResolvedValue(API_KEY_AUTH);
    mockCreate.mockRejectedValue(Object.assign(new Error('unauthorized'), { status: 401 }));

    const { callClaude, lastLLMFailure, describeLLMFailure } = await import('./llm.js');
    expect(await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' })).toBeNull();

    expect(lastLLMFailure()?.kind).toBe('auth');
    expect(describeLLMFailure(lastLLMFailure())).toMatch(/rejected/i);
  });

  it('does not blame credentials for a 429', async () => {
    mockResolveAuth.mockResolvedValue(API_KEY_AUTH);
    mockCreate.mockRejectedValue(Object.assign(new Error('slow down'), { status: 429 }));

    const { callClaude, lastLLMFailure, describeLLMFailure } = await import('./llm.js');
    await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });

    expect(lastLLMFailure()?.kind).toBe('rate-limit');
    const described = describeLLMFailure(lastLLMFailure());
    expect(described).toMatch(/rate limit/i);
    expect(described).toMatch(/are fine/i);
  });

  it('returns null without calling the API when no credentials resolve', async () => {
    mockResolveAuth.mockResolvedValue({ kind: 'none', source: 'none' });

    const { callClaude } = await import('./llm.js');
    const result = await callClaude({ model: 'claude-haiku-4-5', prompt: 'hi' });

    expect(result).toBeNull();
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('parseLLMJson', () => {
  it('parses a bare JSON object', async () => {
    const { parseLLMJson } = await import('./llm.js');
    expect(parseLLMJson('{"a":1}')).toEqual({ a: 1 });
  });

  it('parses a fenced block', async () => {
    const { parseLLMJson } = await import('./llm.js');
    expect(parseLLMJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  // The regression this helper exists for: the model closes the fence and then
  // keeps talking. The old line-anchored fence strip left the prose attached.
  it('parses a fenced block followed by trailing prose', async () => {
    const { parseLLMJson } = await import('./llm.js');
    const raw = '```json\n{"a":1}\n```\n\n**Rationale:** nothing else to say.';
    expect(parseLLMJson(raw)).toEqual({ a: 1 });
  });

  it('prefers the fenced block over a brace slice when prose contains braces', async () => {
    const { parseLLMJson } = await import('./llm.js');
    const raw = '```json\n{"a":1}\n```\n\nAside: the shape is { b: 2 } elsewhere.';
    expect(parseLLMJson(raw)).toEqual({ a: 1 });
  });

  it('falls back to a brace slice when there is no fence', async () => {
    const { parseLLMJson } = await import('./llm.js');
    expect(parseLLMJson('Here you go: {"a":1}\n\nHope that helps.')).toEqual({ a: 1 });
  });

  it('returns null when nothing parses', async () => {
    const { parseLLMJson } = await import('./llm.js');
    expect(parseLLMJson('no json here at all')).toBeNull();
  });

  // The helper does not validate shape — it can lift any valid object out of
  // prose. Callers must guard; this pins the contract they are guarding.
  it('returns a parsed object without validating its shape', async () => {
    const { parseLLMJson } = await import('./llm.js');
    expect(parseLLMJson<{ merges: unknown }>('{"unrelated":true}')).toEqual({ unrelated: true });
  });
});

describe('resolveModel', () => {
  it('prefers an override, then the Claude Code tier model, then the fallback', async () => {
    const { resolveModel } = await import('./llm.js');
    expect(resolveModel(undefined, 'haiku', 'fallback-haiku')).toBe('fallback-haiku');
    process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'gateway-haiku';
    try {
      expect(resolveModel(undefined, 'haiku', 'fallback-haiku')).toBe('gateway-haiku');
      expect(resolveModel(' override-model ', 'haiku', 'fallback-haiku')).toBe('override-model');
      expect(resolveModel(undefined, 'sonnet', 'fallback-sonnet')).toBe('fallback-sonnet');
    } finally {
      process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = '';
    }
  });
});

describe('callClaude gateway routing', () => {
  it('sends a helper credential as a bearer token to the resolved base URL', async () => {
    mockResolveAuth.mockResolvedValueOnce({
      kind: 'authToken',
      value: 'pat-from-helper',
      source: 'Claude Code apiKeyHelper',
      baseURL: 'https://gateway.example.com/api/v2/cortex',
    });
    mockCreate.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: 'end_turn',
    });
    const { callClaude } = await import('./llm.js');

    await expect(callClaude({ model: 'm', prompt: 'p' })).resolves.toMatchObject({ text: 'ok' });
    expect(ctorOptions.at(-1)).toEqual({
      authToken: 'pat-from-helper',
      apiKey: null,
      baseURL: 'https://gateway.example.com/api/v2/cortex',
    });
  });
});
