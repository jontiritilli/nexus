#!/usr/bin/env node
export {};

const args = process.argv.slice(2);

if (args.includes('--mcp')) {
  const { startMcpServer } = await import('./server.js');

  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  await startMcpServer();
} else {
  const { runCli } = await import('./cli/index.js');
  runCli();
}
