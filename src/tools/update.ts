import { updateMemory } from '../vault.js';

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
      },
      required: ['id'],
    },
  },

  handler: async (args: any) => {
    try {
      const patch: { content?: string; tags?: string[]; weight?: number; confidence?: number } = {};
      if (args.content !== undefined) patch.content = typeof args.content === 'string' ? args.content : JSON.stringify(args.content);
      if (args.tags !== undefined) patch.tags = Array.isArray(args.tags) ? args.tags.filter((t: unknown): t is string => typeof t === 'string') : [];
      if (args.weight !== undefined) patch.weight = args.weight;
      if (args.confidence !== undefined) patch.confidence = args.confidence;

      if (Object.keys(patch).length === 0) {
        return {
          content: [{ type: 'text', text: 'No fields to update. Provide at least one of: content, tags, weight, confidence.' }],
          isError: true,
        };
      }

      const updated = await updateMemory(args.id, patch);
      if (!updated) {
        return {
          content: [{ type: 'text', text: `Memory not found: ${args.id}` }],
          isError: true,
        };
      }

      const changed = Object.keys(patch).join(', ');
      return {
        content: [
          {
            type: 'text',
            text: `Updated memory: ${updated.id}\nChanged: ${changed}\nTags: ${updated.tags.join(', ') || 'none'}\nWeight: ${updated.weight} | Confidence: ${updated.confidence}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error updating memory: ${err.message}` }],
        isError: true,
      };
    }
  },
};
