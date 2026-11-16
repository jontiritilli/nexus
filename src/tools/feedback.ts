import { applyFeedback } from '../vault.js';
import { errorMessage } from '../error-message.js';
import type { ToolArgs } from './tool-args.js';

export const feedbackTool = {
  definition: {
    name: 'feedback_memory',
    description:
      'Signal whether a retrieved memory was helpful, wrong, or stale. Adjusts weight and confidence to improve future retrieval quality. Call this when you know the outcome of using a memory — especially after user corrections.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The memory ID to give feedback on.',
        },
        outcome: {
          type: 'string',
          enum: ['helpful', 'wrong', 'stale'],
          description:
            'helpful: memory was accurate and useful (weight +0.05). wrong: memory was incorrect or misleading (confidence -0.2, weight -0.1). stale: memory was once true but is outdated (confidence -0.3).',
        },
      },
      required: ['id', 'outcome'],
    },
  },

  handler: async (args: ToolArgs) => {
    try {
      const updated = await applyFeedback(args.id, args.outcome);
      if (!updated) {
        return {
          content: [{ type: 'text', text: `Memory not found: ${args.id}` }],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: `Feedback applied: ${args.id} (${args.outcome}) → status: ${updated.status}, weight: ${updated.weight.toFixed(3)}, confidence: ${updated.confidence.toFixed(3)}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: `Error in feedback_memory: ${errorMessage(err)}` }],
        isError: true,
      };
    }
  },
};
