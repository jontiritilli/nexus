import { getVaultPath, listMemories, type MemoryType, type Tier } from '../vault.js';
import { normalizeProjectId } from '../project.js';
import { readEvents } from '../provenance.js';
import { paginateByCreated } from '../pagination.js';
import { formatMemoryMetadata } from './memory-read-format.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const listTool = {
  definition: {
    name: 'list_memories',
    description: 'List all memories in the Nexus vault, optionally filtered by type or tags.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['preference', 'pattern', 'context', 'style', 'decision'],
          description: 'Filter by memory type.',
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
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Filter to memories that have any of these tags.',
        },
        limit: {
          type: 'number',
          description: 'Page size from 1 to 100 (default 10).',
        },
        cursor: {
          type: 'string',
          description: 'Opaque next cursor returned by the previous page.',
        },
      },
    },
  },

  handler: async (args: ToolArgs) => {
    try {
      const memories = await listMemories({
        type: args.type as MemoryType | undefined,
        tier: args.tier as Tier | undefined,
        project: args.project,
        tags: args.tags,
        visibility: 'request',
      });

      const scope = JSON.stringify({
        type: args.type ?? '',
        tier: args.tier ?? '',
        project: normalizeProjectId(args.project ?? ''),
        tags: Array.isArray(args.tags) ? [...args.tags].sort() : [],
      });
      const page = paginateByCreated(memories, {
        kind: 'memory',
        scope,
        limit: Number(args.limit ?? 10),
        cursor: args.cursor,
      });

      if (page.items.length === 0) {
        return {
          content: [{ type: 'text', text: `No memories found on this page. Total matching: ${page.total}.` }],
        };
      }

      const allEvents = await readEvents(await getVaultPath());
      const eventsByMemory = new Map<string, typeof allEvents>();
      for (const event of allEvents) {
        const events = eventsByMemory.get(event.memory_id) ?? [];
        events.push(event);
        eventsByMemory.set(event.memory_id, events);
      }
      const lines = page.items.map((memory) =>
        `### ${memory.id}\n${formatMemoryMetadata(memory, eventsByMemory.get(memory.id) ?? [])}`,
      );

      return {
        content: [
          {
            type: 'text',
            text: `Showing ${page.items.length} of ${page.total} matching memories.\n${page.nextCursor ? `Next cursor: ${page.nextCursor}` : 'End of results.'}\n\n${lines.join('\n\n---\n\n')}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error listing memories: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
