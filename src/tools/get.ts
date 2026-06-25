import { getMemory } from '../vault.js';

export const getTool = {
  definition: {
    name: 'get_memory',
    description: 'Fetch a specific memory from the Nexus vault by its ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The memory ID (e.g. pref-concise-responses).',
        },
      },
      required: ['id'],
    },
  },

  handler: async (args: any) => {
    try {
      const memory = await getMemory(args.id);
      if (!memory) {
        return {
          content: [{ type: 'text', text: `Memory not found: ${args.id}` }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: `## ${memory.id}\nType: ${memory.type}\nTags: ${memory.tags.join(', ') || 'none'}\nCreated: ${memory.created}\nWeight: ${memory.weight}\n\n${memory.content}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error fetching memory: ${err.message}` }],
        isError: true,
      };
    }
  },
};
