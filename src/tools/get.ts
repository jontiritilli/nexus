import { getMemory } from '../vault.js';
import { isMemoryVisible } from '../memory-schema.js';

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
      if (!isMemoryVisible(memory, 'request')) {
        return {
          content: [{ type: 'text', text: `Memory is not available for model retrieval: ${args.id}` }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: `## ${memory.id}\nSchema: v${memory.schema_version}\nType: ${memory.type}\nTier: ${memory.tier}${memory.project ? `/${memory.project}` : ''}\nCanonical project: ${memory.canonical_project_id || 'none'}\nStatus: ${memory.status}\nSensitivity: ${memory.sensitivity}\nInjection: ${memory.injection_policy}\nSummary: ${memory.summary}\nTags: ${memory.tags.join(', ') || 'none'}\nCreated: ${memory.created}\nObserved: ${memory.observed_at || 'unknown'}\nWeight: ${memory.weight}\nConfidence: ${memory.confidence}\nEvidence: ${memory.evidence_refs.join(', ') || 'none'}\nSupersedes: ${memory.supersedes.join(', ') || 'none'}\n\n${memory.content}`,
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
