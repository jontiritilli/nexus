import { saveEpisode } from '../episodes.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const episodeSaveTool = {
  definition: {
    name: 'save_episode',
    description:
      'Record a work episode — a short summary of a session, conversation, or focused task. Episodes provide temporal context and help reconstruct what was worked on and when.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short title for the episode (e.g. "Nexus Phase 1 implementation").',
        },
        summary: {
          type: 'string',
          description: 'Narrative summary of what happened, decisions made, and outcomes.',
        },
        project: {
          type: 'string',
          description: 'Project or repo this episode belongs to.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags for filtering.',
        },
        memory_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'IDs of memories that were created or referenced during this episode.',
        },
      },
      required: ['title', 'summary'],
    },
  },

  handler: async (args: ToolArgs) => {
    try {
      const rawTags = args.tags;
      const tags: string[] = Array.isArray(rawTags)
        ? rawTags.filter((t: unknown): t is string => typeof t === 'string')
        : typeof rawTags === 'string'
        ? rawTags.split(',').map((t: string) => t.trim()).filter(Boolean)
        : [];

      const episode = await saveEpisode({
        title: args.title,
        summary: args.summary,
        project: args.project,
        tags,
        memoryIds: args.memory_ids,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Saved episode: ${episode.id}\nTitle: ${episode.title}\nProject: ${episode.project || '—'}\nFile: ${episode.filePath}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error saving episode: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
