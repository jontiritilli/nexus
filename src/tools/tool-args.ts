/**
 * Arguments of an MCP tool call. They arrive as untrusted JSON from the
 * client, and every handler validates the fields it reads at runtime, so the
 * shape is deliberately not asserted here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolArgs = any;
