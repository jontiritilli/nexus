import Anthropic from '@anthropic-ai/sdk';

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
  try {
    const client = new Anthropic();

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
