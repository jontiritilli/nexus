import { applyLifecycleOp } from '../lifecycle.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const supersedeTool = {
  definition: {
    name: 'supersede_memory',
    description: 'Mark an older memory as superseded and link it to an active replacement in the same scope.',
    inputSchema: {
      type: 'object',
      properties: {
        predecessor_id: { type: 'string', description: 'Older memory being replaced.' },
        successor_id: { type: 'string', description: 'Active replacement memory.' },
        evidence_refs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Evidence supporting the supersession.',
        },
        session_id: { type: 'string', description: 'Originating session ID.' },
      },
      required: ['predecessor_id', 'successor_id'],
    },
  },

  handler: async (args: ToolArgs, ctx: { observer?: string } = {}) => {
    try {
      const result = await applyLifecycleOp({
        type: 'supersede',
        predecessorId: args.predecessor_id,
        successorId: args.successor_id,
        evidenceRefs: Array.isArray(args.evidence_refs)
          ? args.evidence_refs.filter((value: unknown): value is string => typeof value === 'string')
          : undefined,
        reason: 'explicit supersession by the user',
      }, { actor: 'user', observer: ctx.observer, sessionId: args.session_id });
      if (result.status === 'dropped') {
        const missing = result.reason === 'unknown-id';
        return {
          content: [{ type: 'text', text: missing ? 'One or both memories were not found.' : `Not superseded: ${result.detail}` }],
          isError: true,
        };
      }
      return {
        content: [{
          type: 'text',
          text: result.status === 'applied' && result.outcome === 'superseded'
            ? `Superseded memory: ${args.predecessor_id} → ${args.successor_id}`
            : `Supersession already recorded: ${args.predecessor_id} → ${args.successor_id}`,
        }],
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error superseding memory: ${errorMessage(err)}` }], isError: true };
    }
  },
};
