/**
 * A Model Context Protocol server for one WhatsApp development number. It wraps
 * one `CloudApiClient` and the webhook simulator, and exposes tools to send
 * every message type, manage templates and media, read the phone number and its
 * business profile, and deliver simulated webhooks to a local endpoint, with a
 * `doctor` check, five resources and two prompts.
 *
 * It is safe by default: every send names its recipient, by phone number or by
 * business-scoped user id, an allow list refuses everyone else, secrets never leave the process, and a dry run answers every
 * tool from an in-process fake Graph API. The `myna-mcp` command serves it over
 * stdio or loopback HTTP.
 *
 * @module index
 */
export {
  type ConfigSource,
  type MynaMcpMode,
  type MynaMcpServerOptions,
  type ResolveConfigInput,
  type ResolvedMynaMcpConfig,
  resolveMynaMcpConfig,
  type TransportChoice,
} from './config.js';
export { MYNA_MCP_DEFAULTS } from './defaults.js';
export {
  PROMPT_NAMES,
  type PromptName,
  RESOURCE_URIS,
  type ResourceUri,
  TOOL_NAMES,
  TOOLSETS,
  type ToolName,
  type Toolset,
} from './names.js';
export type {
  DoctorCheck,
  DoctorCheckStatus,
  DoctorReport,
  SendResult,
  ToolErrorBody,
  ToolErrorKind,
} from './results.js';
export {
  createMynaMcpServer,
  type HttpServerHandle,
  type MynaMcpServer,
  type MynaServerInfo,
  type ServeHttpOptions,
} from './server.js';
