import { applyLifecycleOp } from '../lifecycle.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const forgetTool = {
  definition: {
    name: 'delete_memory',
    description:
      'Remove a memory from the Nexus vault by ID. The deletion is journaled, the claim is tombstoned so an older transcript cannot restore it, and a before-image is kept for 30 days for rollback.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The memory ID to delete.',
        },
        reason: {
          type: 'string',
          description: 'Why the memory is being deleted. Recorded in the lifecycle journal.',
        },
      },
      required: ['id'],
    },
  },

  handler: async (args: ToolArgs, ctx: { observer?: string } = {}) => {
    try {
      const reason = typeof args.reason === 'string' && args.reason.trim()
        ? args.reason.trim()
        : 'deleted by the user through delete_memory';
      // An explicit user deletion is a retraction by the user (D1): it deletes.
      const result = await applyLifecycleOp(
        { type: 'retract', id: args.id, reason, evidenceRefs: [], userStated: true },
        { actor: 'user', observer: ctx.observer },
      );
      const deleted = result.status === 'applied' && result.outcome === 'deleted';
      return {
        content: [
          {
            type: 'text',
            text: deleted ? `Deleted memory: ${args.id}` : `Memory not found: ${args.id}`,
          },
        ],
        isError: !deleted,
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error deleting memory: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
