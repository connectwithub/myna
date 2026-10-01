/**
 * The one place this package imports the MCP TypeScript SDK. Every other module
 * takes what it needs from here, so a change of SDK line touches this file, the
 * transports and the test harness, and nothing else.
 *
 * The server package serves both protocol eras: a client that opens with
 * `initialize` gets the 2025 revisions, and one that probes with
 * `server/discover` gets 2026-07-28. An `McpServer` connected directly to a
 * transport speaks the 2025 revisions only; `serveStdio` and
 * `createMcpHandler` take a factory and negotiate the era per connection.
 */

export {
  NodeStreamableHTTPServerTransport,
  type ToNodeHandlerOptions,
  toNodeHandler,
} from '@modelcontextprotocol/node';
export type {
  CallToolResult,
  ContentBlock,
  CreateMcpHandlerOptions,
  GetPromptResult,
  Implementation,
  McpHandlerRequestOptions,
  McpHttpHandler,
  McpServerFactory,
  PromptMessage,
  ReadResourceResult,
  ServerContext,
  ToolAnnotations,
  Transport,
} from '@modelcontextprotocol/server';
export {
  createMcpHandler,
  InMemoryTransport,
  isLegacyRequest,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
export {
  type ServeStdioOptions,
  type StdioServerHandle,
  StdioServerTransport,
  serveStdio,
} from '@modelcontextprotocol/server/stdio';
