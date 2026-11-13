import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { rememberTool } from './tools/remember.js';
import { recallTool } from './tools/recall.js';
import { getTool } from './tools/get.js';
import { listTool } from './tools/list.js';
import { forgetTool } from './tools/forget.js';
import { updateTool } from './tools/update.js';
import { moveTool } from './tools/move.js';
import { supersedeTool } from './tools/supersede.js';
import { similarTool } from './tools/similar.js';
import { feedbackTool } from './tools/feedback.js';
import { episodeSaveTool } from './tools/episode-save.js';
import { episodeListTool } from './tools/episode-list.js';
import { episodeDeleteTool } from './tools/episode-delete.js';
import { RUNTIME_VERSION } from './version.js';
import { harnessFromClientName } from './memory-schema.js';

const TOOLS = [rememberTool, recallTool, getTool, listTool, forgetTool, updateTool, moveTool, supersedeTool, similarTool, feedbackTool, episodeSaveTool, episodeListTool, episodeDeleteTool];

export async function startMcpServer(): Promise<void> {
  const server = new Server(
    { name: 'nexus', version: RUNTIME_VERSION },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(t => t.definition),
  }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const { name, arguments: args } = request.params;
    const tool = TOOLS.find(t => t.definition.name === name);
    if (!tool) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }
    // Attribute writes to the connected client (Claude Code, Codex, ...).
    const observer = `${harnessFromClientName(server.getClientVersion()?.name)}:mcp`;
    return await tool.handler(args || {}, { observer });
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
