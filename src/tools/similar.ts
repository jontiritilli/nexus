import { getMemory, getVaultPath, touchMemory } from '../vault.js';
import { embed, searchSimilar } from '../embeddings.js';
import { isMemoryVisible } from '../memory-schema.js';
import { sameProject } from '../project.js';
import { errorMessage } from '../error-message.js';
import { formatSearchHit, GET_MEMORY_HINT } from './memory-read-format.js';
import type { ToolArgs } from './tool-args.js';

export const similarTool = {
  definition: {
    name: 'similar_memories',
    description:
      "Find memories semantically similar to a query using vector search. Better than keyword search for conceptual or natural-language queries. Returns compact hits (id, type, summary, sensitivity, score, tags, status) without memory bodies. Call get_memory with an id to read a body, or set include_content to true to return bodies in the results. Falls back gracefully if the index hasn't been built yet.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural language query to find similar memories.',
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
      const vaultPath = await getVaultPath();
      const limit = Math.max(1, Math.min(Number(args.limit ?? 5), 25));

      const queryVec = await embed(args.query);

      const hits = await searchSimilar(vaultPath, queryVec, {
        // Search wider because inactive, expired, or never-inject memories may
        // still have vectors in the rebuildable index.
        limit: Math.max(limit * 10, 50),
        type: args.type,
        tier: args.tier,
        project: args.project,
        visibility: 'request',
      });

      if (hits.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: 'No embeddings indexed yet. Run `nexus index` to build the embedding index.',
            },
          ],
        };
      }

      // Hydrate by canonical ID. getMemory confines any cached file path to
      // the active vault and falls back to Markdown when the index is stale.
      const scored: any[] = [];
      for (const hit of hits) {
        try {
          const m = await getMemory(hit.id);
          if (!m) continue;
          if (
            m.confidence >= 0.5 &&
            isMemoryVisible(m, 'request') &&
            (!args.project || sameProject(m.canonical_project_id || m.project, args.project))
          ) {
            scored.push({ ...m, score: hit.score });
            if (scored.length >= limit) break;
          }
        } catch {
          // file gone or corrupted - skip
        }
      }

      const includeContent = args.include_content === true;
      const lines = scored.map((m) =>
        formatSearchHit(m, { label: 'score', value: m.score.toFixed(3) }, includeContent),
      );
      // A hit only counts as an access when its body is delivered.
      if (includeContent) {
        await Promise.allSettled(scored.map((m) => touchMemory(m)));
      }
      const footer = includeContent ? '' : `\n\n${GET_MEMORY_HINT}`;

      return {
        content: [
          {
            type: 'text',
            text: `Found ${scored.length} similar memories for "${args.query}":\n\n${lines.join('\n\n---\n\n')}${footer}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          { type: 'text', text: `Error in similar_memories: ${errorMessage(err)}` },
        ],
        isError: true,
      };
    }
  },
};
