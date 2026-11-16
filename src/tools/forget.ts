import { deleteMemory } from '../vault.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const forgetTool = {
  definition: {
    name: 'delete_memory',
    description: 'Remove a memory from the Nexus vault by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The memory ID to delete.',
        },
      },
      required: ['id'],
    },
  },

  handler: async (args: ToolArgs) => {
    try {
      const deleted = await deleteMemory(args.id);
      return {
        content: [
          {
            type: 'text',
            text: deleted ? `Deleted memory: ${args.id}` : `Memory not found: ${args.id}`,
          },
        ],
        isError: !deleted,
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error deleting memory: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
