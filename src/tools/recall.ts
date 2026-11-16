import { searchMemories, type MemoryType, type Tier } from '../vault.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const recallTool = {
  definition: {
    name: 'search_memories',
    description:
      "Search the memory vault by keyword. Call this when you need to understand the user's preferences, patterns, or context for a decision. Returns the most relevant memories ranked by relevance.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query — keywords describing what you want to know about the user.',
        },
        type: {
          type: 'string',
          enum: ['preference', 'pattern', 'context', 'style', 'decision'],
          description: 'Optionally filter to a specific memory type.',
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
        limit: {
          type: 'number',
          description: 'Max results to return (default 5).',
        },
      },
      required: ['query'],
    },
  },

  handler: async (args: ToolArgs) => {
    try {
      const results = await searchMemories(args.query, {
        type: args.type as MemoryType | undefined,
        tier: args.tier as Tier | undefined,
        project: args.project,
        limit: args.limit,
        visibility: 'request',
      });

      if (results.length === 0) {
        return {
          content: [{ type: 'text', text: `No memories found for: "${args.query}"` }],
        };
      }

      const lines = results.map(
        m =>
          `### ${m.id} (${m.type}, weight: ${m.weight})\nStatus: ${m.status} | Sensitivity: ${m.sensitivity} | Injection: ${m.injection_policy}\nSummary: ${m.summary}\nTags: ${m.tags.join(', ') || 'none'}\nEvidence: ${m.evidence_refs.join(', ') || 'none'}\n\n${m.content}`
      );

      return {
        content: [
          {
            type: 'text',
            text: `Found ${results.length} memories for "${args.query}":\n\n${lines.join('\n\n---\n\n')}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error searching memories: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
