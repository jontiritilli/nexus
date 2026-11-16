import { deleteEpisode } from '../episodes.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const episodeDeleteTool = {
  definition: {
    name: 'delete_episode',
    description: 'Delete an episode from the Nexus vault by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The episode ID to delete (e.g. ep-2026-06-...).',
        },
      },
      required: ['id'],
    },
  },

  handler: async (args: ToolArgs) => {
    try {
      const deleted = await deleteEpisode(args.id);
      return {
        content: [
          {
            type: 'text',
            text: deleted ? `Deleted episode: ${args.id}` : `Episode not found: ${args.id}`,
          },
        ],
        isError: !deleted,
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error deleting episode: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
