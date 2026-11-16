import { supersedeMemory } from '../vault.js';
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

  handler: async (args: ToolArgs) => {
    try {
      const result = await supersedeMemory(args.predecessor_id, args.successor_id, {
        evidenceRefs: Array.isArray(args.evidence_refs)
          ? args.evidence_refs.filter((value: unknown): value is string => typeof value === 'string')
          : undefined,
        sessionId: args.session_id,
      });
      if (!result) {
        return { content: [{ type: 'text', text: 'One or both memories were not found.' }], isError: true };
      }
      return {
        content: [{
          type: 'text',
          text: result.changed
            ? `Superseded memory: ${args.predecessor_id} → ${args.successor_id}`
            : `Supersession already recorded: ${args.predecessor_id} → ${args.successor_id}`,
        }],
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error superseding memory: ${errorMessage(err)}` }], isError: true };
    }
  },
};
