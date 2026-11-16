import { listEpisodes } from '../episodes.js';
import { normalizeProjectId } from '../project.js';
import { paginateByCreated } from '../pagination.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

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
          description: 'Page size from 1 to 100 (default 5).',
        },
        cursor: {
          type: 'string',
          description: 'Opaque next cursor returned by the previous page.',
        },
        year_month: {
          type: 'string',
          description: 'Filter to a specific month, e.g. "2026-06".',
        },
      },
    },
  },

  handler: async (args: ToolArgs) => {
    try {
      const episodes = await listEpisodes({
        project: args.project,
        tags: args.tags,
        yearMonth: args.year_month,
      });
      const scope = JSON.stringify({
        project: normalizeProjectId(args.project ?? ''),
        tags: Array.isArray(args.tags) ? [...args.tags].sort() : [],
        yearMonth: args.year_month ?? '',
      });
      const page = paginateByCreated(episodes, {
        kind: 'episode',
        scope,
        limit: Number(args.limit ?? 5),
        cursor: args.cursor,
      });

      if (page.items.length === 0) {
        return {
          content: [{ type: 'text', text: `No episodes found on this page. Total matching: ${page.total}.` }],
        };
      }

      const lines = page.items.map(
        (e) =>
          `### ${e.id}\n**${e.title}** — ${e.created}${e.project ? ` (${e.project})` : ''}\nTags: ${e.tags.join(', ') || 'none'}\nMemory IDs: ${e.memoryIds.join(', ') || 'none'}\n\n${e.summary}`
      );

      return {
        content: [
          {
            type: 'text',
            text: `Showing ${page.items.length} of ${page.total} matching episodes.\n${page.nextCursor ? `Next cursor: ${page.nextCursor}` : 'End of results.'}\n\n${lines.join('\n\n---\n\n')}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error listing episodes: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
