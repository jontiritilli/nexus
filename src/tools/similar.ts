import { listMemories, getVaultPath, type MemoryType } from '../vault.js';
import { loadEmbeddingIndex, embed, cosineSim } from '../embeddings.js';

export const similarTool = {
  definition: {
    name: 'similar_memories',
    description:
      "Find memories semantically similar to a query using vector search. Better than keyword search for conceptual or natural-language queries. Falls back gracefully if the index hasn't been built yet.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural language query to find similar memories.',
        },
        type: {
          type: 'string',
          enum: ['preference', 'pattern', 'context', 'style'],
          description: 'Optionally filter to a specific memory type.',
        },
        limit: {
          type: 'number',
          description: 'Max results to return (default 5).',
        },
      },
      required: ['query'],
    },
  },

  handler: async (args: any) => {
    try {
      const vaultPath = await getVaultPath();
      const [memories, index, queryVec] = await Promise.all([
        listMemories({ type: args.type as MemoryType | undefined }),
        loadEmbeddingIndex(vaultPath),
        embed(args.query),
      ]);

      const indexed = memories.filter(m => index[m.id]);
      if (indexed.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: 'No embeddings indexed yet. Run `nexus index` to build the embedding index.',
            },
          ],
        };
      }

      const limit = args.limit ?? 5;
      const scored = indexed
        .map(m => ({ ...m, score: cosineSim(queryVec, index[m.id]) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

      const lines = scored.map(
        m =>
          `### ${m.id} (${m.type}, score: ${m.score.toFixed(3)})\nTags: ${m.tags.join(', ') || 'none'}\n\n${m.content}`
      );

      return {
        content: [
          {
            type: 'text',
            text: `Found ${scored.length} similar memories for "${args.query}":\n\n${lines.join('\n\n---\n\n')}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error in similar_memories: ${err.message}` }],
        isError: true,
      };
    }
  },
};
