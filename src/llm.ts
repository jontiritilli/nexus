import Anthropic from '@anthropic-ai/sdk';
import { claudeCodeEnv, resolveAuth, type AuthSource } from './auth.js';

/**
 * Pick a model: an explicit override, else the model Claude Code is configured
 * to use for this tier (gateways only provision some model IDs), else the
 * built-in default.
 */
export function resolveModel(
  override: string | undefined,
  tier: 'haiku' | 'sonnet',
  fallback: string,
): string {
  return override?.trim()
    || claudeCodeEnv(tier === 'haiku' ? 'ANTHROPIC_DEFAULT_HAIKU_MODEL' : 'ANTHROPIC_DEFAULT_SONNET_MODEL')
    || fallback;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface LLMResponse {
  text: string;
  usage: LLMUsage;
  stopReason: string;
}

/**
 * Why a call failed. `callClaude` returns null on any failure for backwards
 * compatibility, and records the reason here so callers can report something
 * accurate instead of blaming credentials for every error.
 */
export interface LLMFailure {
  kind: 'no-credentials' | 'auth' | 'rate-limit' | 'api' | 'network' | 'empty-response';
  status?: number;
  message: string;
  source?: AuthSource;
}

/**
 * Pull a JSON object out of a model response.
 *
 * Models routinely wrap the payload in a ```json fence and then keep talking —
 * a "Rationale:" paragraph after the closing fence is common. Stripping fences
 * with a line-anchored regex leaves that trailing prose attached and the parse
 * dies, silently dropping a real extraction. So try the most-constrained
 * candidate first and fall back:
 *   1. the contents of the first fenced block
 *   2. the first `{` through the last `}`
 *   3. the whole response, trimmed
 *
 * Candidate 2 over-captures if the trailing prose contains a `}`, but that
 * fails closed (null, same as today) and candidate 1 wins whenever a fence is
 * present. Callers validate the parsed shape themselves.
 */
export function parseLLMJson<T>(raw: string): T | null {
  const fenced = raw.match(/```[a-z]*\s*\n([\s\S]*?)\n?```/);
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');

  const candidates = [
    fenced?.[1],
    firstBrace !== -1 && lastBrace > firstBrace ? raw.slice(firstBrace, lastBrace + 1) : undefined,
    raw,
  ];

  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    try {
      return JSON.parse(candidate.trim()) as T;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

let lastFailure: LLMFailure | null = null;

/** The reason the most recent callClaude() returned null. */
export function lastLLMFailure(): LLMFailure | null {
  return lastFailure;
}

/** Turn a failure into a one-line, actionable message. Contains no secrets. */
export function describeLLMFailure(failure: LLMFailure | null): string {
  if (!failure) return 'Claude call failed for an unknown reason.';
  switch (failure.kind) {
    case 'no-credentials':
      return failure.message;
    case 'auth':
      return `Credentials from ${failure.source} were rejected (HTTP ${failure.status ?? 401}). Re-run \`nexus auth login\`, check your ANTHROPIC_API_KEY, or check the Claude Code apiKeyHelper and ANTHROPIC_BASE_URL.`;
    case 'rate-limit':
      return `Rate limited (HTTP 429). Credentials from ${failure.source} are fine — retry later.`;
    case 'network':
      return `Could not reach the Anthropic API: ${failure.message}`;
    case 'empty-response':
      return `Claude returned no text content: ${failure.message}.`;
    default:
      return `Claude API error${failure.status ? ` (HTTP ${failure.status})` : ''}: ${failure.message}`;
  }
}

export async function callClaude(opts: {
  model: string;
  system?: string;
  prompt: string;
  maxTokens?: number;
  /** Abort the request after this long. Disables SDK retries so the bound holds. */
  timeoutMs?: number;
}): Promise<LLMResponse | null> {
  lastFailure = null;
  const auth = await resolveAuth();
  // No credentials: fail before the network call so callers can report the
  // remediation instead of a generic API failure.
  if (auth.kind === 'none' || !auth.value) {
    lastFailure = {
      kind: 'no-credentials',
      message: auth.warning
        ? `${auth.warning} Run \`nexus auth login\` to store a new token.`
        : 'No Anthropic credentials found. Configure a Claude Code apiKeyHelper, run `nexus auth login` to use your Claude subscription, or set ANTHROPIC_API_KEY to use an API key.',
    };
    return null;
  }

  try {
    // An OAuth/subscription token authenticates via `Authorization: Bearer`, an
    // API key via `x-api-key`; sending either as the other is a 401. Both fields
    // must be set explicitly — the SDK falls back to ANTHROPIC_API_KEY /
    // ANTHROPIC_AUTH_TOKEN for whichever is omitted, which would send *both*
    // headers and silently defeat the resolution order in resolveAuth().
    const client = new Anthropic({
      ...(auth.kind === 'apiKey'
        ? { apiKey: auth.value, authToken: null }
        : { authToken: auth.value, apiKey: null }),
      ...(auth.baseURL ? { baseURL: auth.baseURL } : {}),
      ...(opts.timeoutMs ? { timeout: opts.timeoutMs, maxRetries: 0 } : {}),
    });

    const reqParams: Anthropic.MessageCreateParams = {
      model: opts.model,
      max_tokens: opts.maxTokens ?? 4096,
      messages: [{ role: 'user', content: opts.prompt }],
    };

    if (opts.system) {
      (reqParams as any).system = [
        {
          type: 'text',
          text: opts.system,
          cache_control: { type: 'ephemeral' },
        },
      ];
    }

    const response = await client.messages.create(reqParams);
    // Gateways and newer models may lead with non-text blocks (for example
    // thinking), so collect every text block rather than trusting content[0].
    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (!text) {
      const types = response.content.map((block) => block.type).join(', ') || 'none';
      lastFailure = {
        kind: 'empty-response',
        message: `no text block in response (stop_reason: ${response.stop_reason ?? 'unknown'}; blocks: ${types})`,
      };
      return null;
    }

    return {
      text,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: (response.usage as any).cache_read_input_tokens ?? 0,
      },
      stopReason: response.stop_reason ?? 'end_turn',
    };
  } catch (err) {
    lastFailure = classify(err, auth.source);
    return null;
  }
}

function classify(err: unknown, source: AuthSource): LLMFailure {
  const status = (err as { status?: number }).status;
  const message = err instanceof Error ? err.message : String(err);
  if (status === 401 || status === 403) return { kind: 'auth', status, message, source };
  if (status === 429) return { kind: 'rate-limit', status, message, source };
  if (typeof status === 'number') return { kind: 'api', status, message, source };
  return { kind: 'network', message, source };
}
