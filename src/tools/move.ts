import { moveMemory, type MemoryType, type Tier } from '../vault.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const moveTool = {
  definition: {
    name: 'move_memory',
    description: 'Move a memory to a different type, tier, or canonical project without changing its identity.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory ID to move.' },
        type: {
          type: 'string',
          enum: ['preference', 'pattern', 'context', 'style', 'decision'],
        },
        tier: { type: 'string', enum: ['global', 'project'] },
        project: { type: 'string', description: 'Project name for project-tier memories.' },
        canonical_project_id: { type: 'string', description: 'Stable canonical project ID.' },
      },
      required: ['id'],
    },
  },

  handler: async (args: ToolArgs) => {
    try {
      const validTypes: MemoryType[] = ['preference', 'pattern', 'context', 'style', 'decision'];
      if (args.type !== undefined && !validTypes.includes(args.type)) {
        return { content: [{ type: 'text', text: 'Invalid memory type.' }], isError: true };
      }
      if (args.tier !== undefined && !['global', 'project'].includes(args.tier)) {
        return { content: [{ type: 'text', text: 'Invalid memory tier.' }], isError: true };
      }
      if (args.tier === 'project' && !args.project) {
        return { content: [{ type: 'text', text: 'Project is required for project-tier memories.' }], isError: true };
      }
      const moved = await moveMemory(args.id, {
        type: args.type as MemoryType | undefined,
        tier: args.tier as Tier | undefined,
        project: args.project,
        canonical_project_id: args.canonical_project_id,
      });
      if (!moved) {
        return { content: [{ type: 'text', text: `Memory not found: ${args.id}` }], isError: true };
      }
      return {
        content: [{
          type: 'text',
          text: `Moved memory: ${moved.id}\nType: ${moved.type}\nTier: ${moved.tier}${moved.project ? `/${moved.project}` : ''}\nCanonical project: ${moved.canonical_project_id || 'none'}\nFile: ${moved.filePath}`,
        }],
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error moving memory: ${errorMessage(err)}` }], isError: true };
    }
  },
};
