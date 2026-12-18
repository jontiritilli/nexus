import { type MemoryType, type Tier } from '../vault.js';
import { applyLifecycleOp } from '../lifecycle.js';
import { findNearDuplicates, NEAR_DUPLICATE_THRESHOLD } from '../near-duplicates.js';
import {
  MEMORY_INJECTION_POLICIES,
  MEMORY_SENSITIVITIES,
  isMemoryInjectionPolicy,
  isMemorySensitivity,
  cleanCitations,
  isMemoryLevel,
} from '../memory-schema.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const rememberTool = {
  definition: {
    name: 'save_memory',
    description:
      'Save a durable memory to the Nexus vault. Use this to record preferences, patterns, context, or style notes that should inform future behavior.',
    inputSchema: {
      type: 'object',
      properties: {
        tier: {
          type: 'string',
          enum: ['global', 'project'],
          description:
            'Tier: global (user-level) or project (scoped to a repo). Default: global.',
        },
        project: {
          type: 'string',
          description: 'Project/repo name. Required when tier is "project".',
        },
        content: {
          type: 'string',
          description: 'The memory content to store.',
        },
        type: {
          type: 'string',
          enum: ['preference', 'pattern', 'context', 'style', 'decision'],
          description:
            'preference = how the user likes things done; pattern = recurring decisions; context = project/role background; style = communication/coding style; decision = one-time architectural or strategic choices with rationale (never ages out).',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags for filtering and retrieval.',
        },
        title: {
          type: 'string',
          description:
            'Optional short title used to generate the memory ID slug.',
        },
        weight: {
          type: 'number',
          description:
            'Importance weight 0.0–1.0 (default 0.5). Higher = returned first in search.',
        },
        confidence: {
          type: 'number',
          description:
            'Confidence 0.0–1.0 (default 1.0). Below 0.5 is filtered from search results.',
        },
        summary: {
          type: 'string',
          description: 'Concise retrieval summary. Defaults to the first meaningful content line.',
        },
        sensitivity: {
          type: 'string',
          enum: MEMORY_SENSITIVITIES,
          description: 'Sensitivity classification. Sensitive values default to restrictive injection.',
        },
        injection_policy: {
          type: 'string',
          enum: MEMORY_INJECTION_POLICIES,
          description: 'automatic (may be injected into prompts) or on_request (retrievable by tools, never injected into prompts).',
        },
        observed_at: { type: 'string', description: 'When the fact was observed.' },
        valid_from: { type: 'string', description: 'Earliest known validity timestamp.' },
        expires_at: { type: 'string', description: 'Known expiry or review timestamp.' },
        evidence_refs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Episode, transcript-turn, or source references supporting the memory.',
        },
        citations: {
          type: 'array',
          description: 'Code this memory describes: file relative to the project repo root (absolute or ~/ for global memories), optional line_start/line_end/symbol/commit. Memories whose citations all stop resolving are withheld from injection.',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string' },
              line_start: { type: 'integer', minimum: 1 },
              line_end: { type: 'integer', minimum: 1 },
              symbol: { type: 'string' },
              commit: { type: 'string' },
            },
            required: ['file'],
          },
        },
        level: {
          type: 'string',
          enum: ['explicit', 'deductive', 'inductive'],
          description: 'How the memory was derived: explicit (stated), deductive (follows from derived_from premises), or inductive (a generalization over at least 2 derived_from memories; confidence is capped by source count).',
        },
        derived_from: {
          type: 'array',
          items: { type: 'string' },
          description: 'IDs of the memories this one was derived from.',
        },
        allow_duplicate: {
          type: 'boolean',
          description: `Save even when an existing memory in the same scope is at least ${NEAR_DUPLICATE_THRESHOLD} similar. Prefer update_memory or supersede_memory on the match instead.`,
        },
      },
      required: ['content', 'type'],
    },
  },

  handler: async (args: ToolArgs, ctx: { observer?: string } = {}) => {
    try {
      const validTypes: MemoryType[] = [
        'preference',
        'pattern',
        'context',
        'style',
        'decision',
      ];
      if (!validTypes.includes(args.type)) {
        return {
          content: [
            {
              type: 'text',
              text: `Invalid type "${args.type}". Must be one of: ${validTypes.join(', ')}`,
            },
          ],
          isError: true,
        };
      }

      const rawContent = args.content;
      const content =
        typeof rawContent === 'string'
          ? rawContent
          : JSON.stringify(rawContent);
      const tags = Array.isArray(args.tags)
        ? args.tags
            .filter((t: unknown): t is string => typeof t === 'string')
            .map((t: string) => t.trim())
            .filter(Boolean)
        : [];
      for (const [field, value] of [['weight', args.weight], ['confidence', args.confidence]] as const) {
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)) {
          return {
            content: [{ type: 'text', text: `Invalid ${field}: must be a number between 0 and 1` }],
            isError: true,
          };
        }
      }
      if (args.sensitivity !== undefined && !isMemorySensitivity(args.sensitivity)) {
        return {
          content: [{ type: 'text', text: 'Invalid sensitivity.' }],
          isError: true,
        };
      }
      if (args.level !== undefined && !isMemoryLevel(args.level)) {
        return { content: [{ type: 'text', text: 'Invalid level.' }], isError: true };
      }
      if (args.injection_policy !== undefined && !isMemoryInjectionPolicy(args.injection_policy)) {
        return {
          content: [{ type: 'text', text: args.injection_policy === 'never' ? 'Injection policy "never" is retired. Use "on_request".' : 'Invalid injection_policy.' }],
          isError: true,
        };
      }
      const tier = (args.tier as Tier) ?? 'global';
      if (args.allow_duplicate !== true) {
        const matches = await findNearDuplicates({ content, tags }, tier === 'project' ? args.project ?? '' : '');
        if (matches.length) {
          const lines = matches.map(({ memory, score }) =>
            `- ${memory.id} (${memory.type}, similarity ${score.toFixed(3)}, ${memory.status}): ${memory.summary}`);
          return {
            content: [{
              type: 'text',
              text: [
                `Not saved: ${matches.length} existing memor${matches.length === 1 ? 'y is' : 'ies are'} nearly identical in this scope.`,
                ...lines,
                'Merge with update_memory, replace with supersede_memory, or call save_memory again with allow_duplicate: true if this is genuinely distinct.',
              ].join('\n'),
            }],
          };
        }
      }
      const result = await applyLifecycleOp({ type: 'create', memory: {
        content,
        type: args.type as MemoryType,
        tier,
        project: args.project ?? '',
        tags,
        title: args.title,
        weight: args.weight,
        confidence: args.confidence,
        summary: args.summary,
        sensitivity: args.sensitivity,
        injection_policy: args.injection_policy,
        observed_at: args.observed_at,
        valid_from: args.valid_from,
        expires_at: args.expires_at,
        evidence_refs: Array.isArray(args.evidence_refs)
          ? args.evidence_refs.filter((value: unknown): value is string => typeof value === 'string')
          : undefined,
        citations: cleanCitations(args.citations),
        ...(ctx.observer ? { observer: ctx.observer } : {}),
        ...(isMemoryLevel(args.level) ? { level: args.level } : {}),
        ...(Array.isArray(args.derived_from)
          ? { derived_from: args.derived_from.filter((value: unknown): value is string => typeof value === 'string') }
          : {}),
      } }, { actor: 'user', observer: ctx.observer });
      if (result.status !== 'applied' || !result.memory) {
        const detail = result.status === 'dropped' ? result.detail : 'The memory already exists.';
        return { content: [{ type: 'text', text: `Not saved: ${detail}` }], isError: true };
      }
      const memory = result.memory;
      return {
        content: [
          {
            type: 'text',
            text: `Saved memory: ${memory.id}\nType: ${memory.type}\nTier: ${memory.tier}${memory.project ? `/${memory.project}` : ''}\nStatus: ${memory.status}\nSensitivity: ${memory.sensitivity} | Injection: ${memory.injection_policy}\nTags: ${memory.tags.join(', ') || 'none'}\nFile: ${memory.filePath}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          { type: 'text', text: `Error saving memory: ${errorMessage(err)}` },
        ],
        isError: true,
      };
    }
  },
};
