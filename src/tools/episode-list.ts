import { listEpisodes } from '../episodes.js';

export const episodeListTool = {
  definition: {
    name: 'list_episodes',
    description:
      'List recent work episodes. Use at session start to recall what was worked on previously, or when the user asks about recent activity.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Filter to episodes for a specific project.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Filter to episodes with any of these tags.',
        },
        limit: {
          type: 'number',
          description: 'Max episodes to return (default 5).',
        },
        year_month: {
          type: 'string',
          description: 'Filter to a specific month, e.g. "2026-06".',
        },
      },
    },
  },

  handler: async (args: any) => {
    try {
      const episodes = await listEpisodes({
        project: args.project,
        tags: args.tags,
        limit: args.limit ?? 5,
        yearMonth: args.year_month,
      });

      if (episodes.length === 0) {
        return {
          content: [{ type: 'text', text: 'No episodes found.' }],
        };
      }

      const lines = episodes.map(
        (e) =>
          `### ${e.id}\n**${e.title}** — ${e.created}${e.project ? ` (${e.project})` : ''}\nTags: ${e.tags.join(', ') || 'none'}\n\n${e.summary}`
      );

      return {
        content: [
          {
            type: 'text',
            text: `${episodes.length} episodes:\n\n${lines.join('\n\n---\n\n')}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [{ type: 'text', text: `Error listing episodes: ${err.message}` }],
        isError: true,
      };
    }
  },
};
