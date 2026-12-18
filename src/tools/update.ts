import { type MemoryUpdatePatch } from '../vault.js';
import { applyLifecycleOp } from '../lifecycle.js';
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

export const updateTool = {
  definition: {
    name: 'update_memory',
    description:
      'Update an existing memory in the Nexus vault. Patches content, tags, weight, or confidence in place — preserving the ID, created date, and access history. Type and tier cannot be changed (they affect file location).',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The memory ID to update.',
        },
        content: {
          type: 'string',
          description: 'New content to replace the existing body.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'New tag list (replaces existing tags entirely).',
        },
        weight: {
          type: 'number',
          description: 'New importance weight 0.0–1.0.',
        },
        confidence: {
          type: 'number',
          description: 'New confidence 0.0–1.0.',
        },
        summary: { type: 'string', description: 'New concise summary.' },
        status: {
          type: 'string',
          enum: ['active', 'contested', 'archived'],
          description: 'Lifecycle status. Use supersede_memory for superseded.',
        },
        observed_at: { type: 'string', description: 'When the fact was observed.' },
        valid_from: { type: 'string', description: 'Earliest validity timestamp; empty clears.' },
        expires_at: { type: 'string', description: 'Expiry timestamp; empty clears.' },
        evidence_refs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Replacement evidence reference list.',
        },
        citations: {
          type: 'array',
          description: 'Replacement citation list (empty clears). Code this memory describes: file relative to the project repo root (absolute or ~/ for global memories), optional line_start/line_end/symbol/commit. Memories whose citations all stop resolving are withheld from injection.',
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
          description: 'Replacement list of source memory IDs.',
        },
        sensitivity: { type: 'string', enum: MEMORY_SENSITIVITIES },
        injection_policy: {
          type: 'string',
          enum: MEMORY_INJECTION_POLICIES,
          description: 'automatic (may be injected into prompts) or on_request (retrievable by tools, never injected into prompts).',
        },
      },
      required: ['id'],
    },
  },

  handler: async (args: ToolArgs, ctx: { observer?: string } = {}) => {
    try {
      const patch: MemoryUpdatePatch = {};
      if (args.content !== undefined) patch.content = typeof args.content === 'string' ? args.content : JSON.stringify(args.content);
      if (args.tags !== undefined) patch.tags = Array.isArray(args.tags) ? args.tags.filter((t: unknown): t is string => typeof t === 'string') : [];
      if (args.weight !== undefined) patch.weight = args.weight;
      if (args.confidence !== undefined) patch.confidence = args.confidence;
      if (args.summary !== undefined) patch.summary = args.summary;
      if (args.status !== undefined) {
        if (!['active', 'contested', 'archived'].includes(args.status)) {
          return { content: [{ type: 'text', text: 'Invalid status. Use supersede_memory for superseded.' }], isError: true };
        }
        patch.status = args.status;
      }
      if (args.observed_at !== undefined) patch.observed_at = args.observed_at;
      if (args.valid_from !== undefined) patch.valid_from = args.valid_from;
      if (args.expires_at !== undefined) patch.expires_at = args.expires_at;
      if (args.evidence_refs !== undefined) {
        patch.evidence_refs = Array.isArray(args.evidence_refs)
          ? args.evidence_refs.filter((value: unknown): value is string => typeof value === 'string')
          : [];
      }
      if (args.citations !== undefined) patch.citations = cleanCitations(args.citations);
      if (args.level !== undefined) {
        if (!isMemoryLevel(args.level)) {
          return { content: [{ type: 'text', text: 'Invalid level.' }], isError: true };
        }
        patch.level = args.level;
      }
      if (args.derived_from !== undefined) {
        patch.derived_from = Array.isArray(args.derived_from)
          ? args.derived_from.filter((value: unknown): value is string => typeof value === 'string')
          : [];
      }
      if (args.sensitivity !== undefined) {
        if (!isMemorySensitivity(args.sensitivity)) {
          return { content: [{ type: 'text', text: 'Invalid sensitivity.' }], isError: true };
        }
        patch.sensitivity = args.sensitivity;
      }
      if (args.injection_policy !== undefined) {
        if (!isMemoryInjectionPolicy(args.injection_policy)) {
          return { content: [{ type: 'text', text: args.injection_policy === 'never' ? 'Injection policy "never" is retired. Use "on_request".' : 'Invalid injection_policy.' }], isError: true };
        }
        patch.injection_policy = args.injection_policy;
      }

      if (Object.keys(patch).length === 0) {
        return {
          content: [{ type: 'text', text: 'No fields to update.' }],
          isError: true,
        };
      }

      const result = await applyLifecycleOp(
        { type: 'update', id: args.id, patch },
        { actor: 'user', observer: ctx.observer },
      );
      if (result.status === 'dropped' && result.reason === 'unknown-id') {
        return {
          content: [{ type: 'text', text: `Memory not found: ${args.id}` }],
          isError: true,
        };
      }
      if (result.status !== 'applied' || !result.memory) {
        const detail = result.status === 'dropped' ? result.detail : 'The update was already applied.';
        return { content: [{ type: 'text', text: `Not updated: ${detail}` }], isError: true };
      }
      const updated = result.memory;

      const changed = Object.keys(patch).join(', ');
      return {
        content: [
          {
            type: 'text',
            text: `Updated memory: ${updated.id}\nChanged: ${changed}\nStatus: ${updated.status}\nSensitivity: ${updated.sensitivity} | Injection: ${updated.injection_policy}\nTags: ${updated.tags.join(', ') || 'none'}\nWeight: ${updated.weight} | Confidence: ${updated.confidence}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error updating memory: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
