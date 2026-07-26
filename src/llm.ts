import Anthropic from '@anthropic-ai/sdk';
import { resolveAuth } from './auth.js';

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

export async function callClaude(opts: {
  model: string;
  system?: string;
  prompt: string;
  maxTokens?: number;
}): Promise<LLMResponse | null> {
  const auth = await resolveAuth();
  // No credentials: fail before the network call so callers can report the
  // remediation from authHint() instead of a generic API failure.
  if (auth.kind === 'none') return null;

  try {
    // An OAuth/subscription token authenticates via `Authorization: Bearer`,
    // an API key via `x-api-key`. Sending either as the other is a 401.
    const client = new Anthropic(
      auth.kind === 'apiKey' ? { apiKey: auth.value } : { authToken: auth.value },
    );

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
    const block = response.content[0];
    if (!block || block.type !== 'text') return null;

    return {
      text: block.text.trim(),
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: (response.usage as any).cache_read_input_tokens ?? 0,
      },
      stopReason: response.stop_reason ?? 'end_turn',
    };
  } catch {
    return null;
  }
}
