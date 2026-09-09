import { listMemories, type MemoryType, type Tier } from '../vault.js';

export const listTool = {
  definition: {
    name: 'list_memories',
    description: 'List all memories in the Nexus vault, optionally filtered by type or tags.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['preference', 'pattern', 'context', 'style', 'decision'],
          description: 'Filter by memory type.',
        },
        tier: {
          type: 'string',
          enum: ['global', 'project'],
          description: 'Filter by tier.',
        },
        project: {
          type: 'string',
          description: 'Filter to memories for a specific project.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Filter to memories that have any of these tags.',
        },
      },
    },
  },

  handler: async (args: any) => {
    try {
      const memories = await listMemories({
        type: args.type as MemoryType | undefined,
        tier: args.tier as Tier | undefined,
        project: args.project,
        tags: args.tags,
        visibility: 'request',
      });

      if (memories.length === 0) {
        return {
          content: [{ type: 'text', text: 'No memories found.' }],
        };
      }

      const lines = memories.map(
        m =>
          `- **${m.id}** (${m.type}, ${m.status}, ${m.injection_policy}) [${m.tags.join(', ') || 'no tags'}] — ${m.summary.slice(0, 80)}`
      );

      return {
        content: [
          {
            type: 'text',
            text: `${memories.length} memories:\n\n${lines.join('\n')}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error listing memories: ${err.message}` }],
        isError: true,
      };
    }
  },
};
