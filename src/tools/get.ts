import { getMemory, getVaultPath } from '../vault.js';
import { isMemoryVisible } from '../memory-schema.js';
import { readEvents } from '../provenance.js';
import { formatMemoryMetadata } from './memory-read-format.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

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

  handler: async (args: ToolArgs) => {
    try {
      const memory = await getMemory(args.id);
      if (!memory) {
        return {
          content: [{ type: 'text', text: `Memory not found: ${args.id}` }],
          isError: true,
        };
      }
      if (!isMemoryVisible(memory, 'request')) {
        return {
          content: [{ type: 'text', text: `Memory is not available for model retrieval: ${args.id}` }],
          isError: true,
        };
      }
      const events = await readEvents(await getVaultPath(), { memoryId: memory.id });
      return {
        content: [
          {
            type: 'text',
            text: `## ${memory.id}\n${formatMemoryMetadata(memory, events)}\n\n${memory.content}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error fetching memory: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
