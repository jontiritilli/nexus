import { searchMemories, type MemoryType, type Tier } from '../vault.js';
import { errorMessage } from '../error-message.js';
import { formatSearchHit, GET_MEMORY_HINT } from './memory-read-format.js';
import type { ToolArgs } from './tool-args.js';

export const recallTool = {
  definition: {
    name: 'search_memories',
    description:
      "Search the memory vault by keyword. Call this when you need to understand the user's preferences, patterns, or context for a decision. Returns compact hits (id, type, summary, sensitivity, weight, tags, status) ranked by relevance, without memory bodies. Call get_memory with an id to read a body, or set include_content to true to return bodies in the results.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query - keywords describing what you want to know about the user.',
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
        include_content: {
          type: 'boolean',
          description: 'Return full memory bodies with each hit (default false). Prefer get_memory for the few bodies you need.',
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

      const includeContent = args.include_content === true;
      const lines = results.map((m) =>
        formatSearchHit(m, { label: 'weight', value: String(m.weight) }, includeContent),
      );
      const footer = includeContent ? '' : `\n\n${GET_MEMORY_HINT}`;

      return {
        content: [
          {
            type: 'text',
            text: `Found ${results.length} memories for "${args.query}":\n\n${lines.join('\n\n---\n\n')}${footer}`,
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
