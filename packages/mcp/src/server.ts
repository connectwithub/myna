import { CloudApiClient, ValidationError } from '@mynakit/cloud-api';
import type { FakeGraphApi } from '@mynakit/cloud-api/testing';
import { DEFAULT_CATALOG } from './catalog.js';
import {
  type MynaMcpMode,
  type MynaMcpServerOptions,
  resolveServerSettings,
  type ServerSettings,
} from './config.js';
import { type Catalog, createContext, type MynaContext, type ServerRuntime } from './context.js';
import { MYNA_MCP_DEFAULTS } from './defaults.js';
import { startDryRun } from './dry-run.js';
import type { ToolName, Toolset } from './names.js';
import { enabledTools, registerAll } from './registry.js';
import { resolveRoot } from './safety/paths.js';
import { createRedactor } from './safety/redact.js';
import { McpServer } from './sdk.js';
import { serveHttp } from './transports/http.js';
import { serveStdio } from './transports/stdio.js';
import { PACKAGE_VERSION } from './version.js';

/** The name the server gives itself in `serverInfo`. */
export const SERVER_NAME = 'myna';

/** What a running server reports about itself. It holds no secret. */
export interface MynaServerInfo {
  /** The package version. */
  readonly version: string;
  /** `live` or `dry_run`. */
  readonly mode: MynaMcpMode;
  /** The phone-number id the tools act on: the configured one, or the fake's in a dry run. */
  readonly phoneNumberId: string;
  /** The business account id the template tools act on, when there is one. */
  readonly businessAccountId?: string;
  /** The Graph API version in request paths. */
  readonly graphApiVersion: string;
  /** Whether an allow list is set, and how many recipients it holds. */
  readonly allowList: {
    /** An allow list is set. */
    readonly enabled: boolean;
    /** Recipients on it: phone numbers and business-scoped user ids together. */
    readonly size: number;
  };
  /** The toolsets served. */
  readonly toolsets: ReadonlyArray<Toolset>;
  /** The tools served, in `TOOL_NAMES` order. */
  readonly tools: ReadonlyArray<ToolName>;
}

/** Where `serveHttp` listens. */
export interface ServeHttpOptions {
  /** A loopback address. Default `127.0.0.1`. */
  host?: '127.0.0.1' | '::1' | 'localhost' | undefined;
  /** The port; 0 picks a free one. Default 8790. */
  port?: number | undefined;
  /** The endpoint's path. Default `/mcp`. */
  path?: string | undefined;
}

/** A running HTTP endpoint. */
export interface HttpServerHandle {
  /** The endpoint's URL, e.g. `http://127.0.0.1:8790/mcp`. */
  readonly url: string;
  /** Stop listening and close open connections. */
  close(): Promise<void>;
}

/**
 * A Myna MCP server: one Graph client for one development number, its tools,
 * resources and prompts.
 *
 * To serve a transport of your own, either connect `server` to it, which
 * speaks the 2025 protocol revisions, or hand `createServer` to one of the
 * SDK's era-negotiating entries (`serveStdio(factory, { transport })` from
 * `@modelcontextprotocol/server/stdio`, or `createMcpHandler(factory)`), which
 * also serve the 2026-07-28 revision. `serveStdio()` and `serveHttp()` here do
 * the latter.
 */
export interface MynaMcpServer {
  /**
   * One SDK server with every tool, resource and prompt registered, for
   * connecting one transport directly with `server.connect(transport)`. The
   * same instance every time. Connected directly, an SDK server speaks the
   * 2025 protocol revisions only; use {@link MynaMcpServer.createServer} with
   * an era-negotiating entry for the 2026-07-28 revision.
   */
  readonly server: McpServer;
  /**
   * A new SDK server with every tool, resource and prompt registered, for one
   * connection: the factory the SDK's era-negotiating entries take, such as
   * `serveStdio(() => myna.createServer(), { transport })`. Every server it
   * makes shares this server's Graph client, dry-run fake, simulator, send
   * window and concurrency limit, which `close()` stops; the entry that
   * served a connection closes that connection's SDK server.
   *
   * @throws {Error} once `close()` has been called.
   */
  createServer(): McpServer;
  /** What the server is configured with, without secrets. */
  readonly info: MynaServerInfo;
  /** The dry run's fake Graph API, for inspecting what the tools did; `undefined` in live mode. */
  readonly graph: FakeGraphApi | undefined;
  /**
   * Serve over the process's stdin and stdout, with an SDK server from
   * `createServer` and the protocol revision the client negotiates; resolves
   * when the input ends.
   */
  serveStdio(): Promise<void>;
  /**
   * Serve Streamable HTTP on a loopback address, statelessly: each request
   * gets an SDK server from `createServer`, in either protocol era, and a JSON
   * response.
   */
  serveHttp(options?: ServeHttpOptions): Promise<HttpServerHandle>;
  /** Stop the transports, the status loops and the dry run's fake. */
  close(): Promise<void>;
}

/**
 * Create a server. It never reads `process.env`: pass options, or build them
 * with `resolveMynaMcpConfig`. In dry-run mode the fake Graph API starts first.
 * In live mode without an allow list, one warning goes to the log.
 *
 * ```ts
 * const myna = await createMynaMcpServer({ dryRun: true, allowedRecipients: ['15550001111'] });
 * await myna.serveStdio();
 * ```
 *
 * @throws {ValidationError} for invalid options, with the path of each problem.
 */
export async function createMynaMcpServer(options: MynaMcpServerOptions): Promise<MynaMcpServer> {
  return (await startServer(options)).server;
}

/** A server and the runtime behind it, for the CLI and the tests. */
export interface StartedServer {
  /** The public server. */
  readonly server: MynaMcpServer;
  /** Its context and SDK server factory. */
  readonly runtime: ServerRuntime;
}

/**
 * Start a server with a given catalog: what `createMynaMcpServer` does, with
 * access to the runtime the transports need.
 *
 * @param cwd The directory a relative or missing `root` is resolved against.
 */
export async function startServer(
  options: MynaMcpServerOptions,
  catalog: Catalog = DEFAULT_CATALOG,
  cwd: string = process.cwd(),
): Promise<StartedServer> {
  const settings = resolveServerSettings(options, cwd);
  const root = await realRoot(settings);
  const redactor = createRedactor([settings.accessToken, settings.appSecret, settings.httpToken]);

  let graph: FakeGraphApi | undefined;
  let client: CloudApiClient;
  if (settings.mode === 'dry_run') {
    const dryRun = await startDryRun({
      apiVersion: settings.graphApiVersion,
      fetch: settings.fetch,
    });
    graph = dryRun.graph;
    client = new CloudApiClient(dryRun.clientOptions);
  } else {
    client = new CloudApiClient({
      accessToken: settings.accessToken ?? '',
      phoneNumberId: settings.phoneNumberId ?? '',
      businessAccountId: settings.businessAccountId,
      apiVersion: settings.graphApiVersion,
      ...(settings.baseUrl === undefined ? {} : { baseUrl: settings.baseUrl }),
      ...(settings.fetch === undefined ? {} : { fetch: settings.fetch }),
      timeoutMs: MYNA_MCP_DEFAULTS.graphTimeoutMs,
      retry: { ...MYNA_MCP_DEFAULTS.graphRetry },
    });
  }

  const owned = createContext({
    settings,
    version: PACKAGE_VERSION,
    root,
    client,
    graph,
    redactor,
    catalog,
  });
  const { ctx } = owned;
  if (ctx.mode === 'live' && settings.allowList === undefined) {
    ctx.log.warn(
      'No allow list is set: the send tools may message any recipient. Set MYNA_MCP_ALLOWED_RECIPIENTS to limit them.',
    );
  }

  const runtime: ServerRuntime = {
    ctx,
    createSdkServer: () => {
      const server = new McpServer(
        { name: SERVER_NAME, version: ctx.version },
        { instructions: serverInstructions(ctx) },
      );
      registerAll(server, ctx);
      return server;
    },
  };
  return { server: new RunningServer(runtime, owned.close), runtime };
}

/**
 * The server's instructions to the model: a development number, `doctor`
 * first, how to tell the modes apart, the allow list, the resend rule, and
 * where statuses come from.
 */
export function serverInstructions(ctx: MynaContext): string {
  const lines = [
    `This server works with one WhatsApp development number (phone-number id ${ctx.client.phoneNumberId}) through Myna.`,
    'Call doctor first: it checks the configuration without sending anything.',
    ctx.mode === 'dry_run'
      ? 'It is in dry-run mode: an in-process fake answers instead of Meta, results carry mode "dry_run", and every summary starts with "[dry run]".'
      : 'It is in live mode: calls reach Meta, and results carry mode "live". In a dry run they carry mode "dry_run" and summaries start with "[dry run]".',
    ctx.settings.allowList === undefined
      ? 'Every send names its recipient in `to` (a phone number) or in `recipient` (a business-scoped user id), exactly one of the two; no allow list is set.'
      : 'Every send names its recipient in `to` (a phone number) or in `recipient` (a business-scoped user id), exactly one of the two, and only recipients on the allow list are accepted; others get recipient_not_allowed and nothing is sent.',
    'One-tap, zero-tap and copy-code authentication templates need `to`: Meta refuses them by `recipient` with error 131062, so send those to a phone number.',
    'A send that ends in delivery_unknown may have been sent: never resend it automatically. Check the recipient’s chat or wait for a status webhook, because a resend may deliver twice.',
    'Acceptance is not delivery: sent, delivered and read arrive as status webhooks, which the simulate_* tools deliver to a local endpoint.',
  ];
  return lines.join('\n');
}

class RunningServer implements MynaMcpServer {
  readonly info: MynaServerInfo;
  readonly #runtime: ServerRuntime;
  readonly #closeContext: () => Promise<void>;
  #server: McpServer | undefined;

  constructor(runtime: ServerRuntime, closeContext: () => Promise<void>) {
    this.#runtime = runtime;
    this.#closeContext = closeContext;
    this.info = describeServer(runtime.ctx);
  }

  get server(): McpServer {
    this.#server ??= this.#runtime.createSdkServer();
    return this.#server;
  }

  get graph(): FakeGraphApi | undefined {
    return this.#runtime.ctx.graph;
  }

  createServer(): McpServer {
    if (this.#runtime.ctx.closed)
      throw new Error('Cannot create an SDK server: the server is closed');
    return this.#runtime.createSdkServer();
  }

  serveStdio(): Promise<void> {
    return serveStdio(this.#runtime);
  }

  serveHttp(options?: ServeHttpOptions): Promise<HttpServerHandle> {
    return serveHttp(this.#runtime, options);
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    try {
      await server?.close();
    } finally {
      await this.#closeContext();
    }
  }
}

function describeServer(ctx: MynaContext): MynaServerInfo {
  const allowList = ctx.settings.allowList;
  return Object.freeze({
    version: ctx.version,
    mode: ctx.mode,
    phoneNumberId: ctx.client.phoneNumberId,
    ...(ctx.client.businessAccountId === undefined
      ? {}
      : { businessAccountId: ctx.client.businessAccountId }),
    graphApiVersion: ctx.settings.graphApiVersion,
    allowList: Object.freeze({
      enabled: allowList !== undefined,
      size: (allowList?.phones.length ?? 0) + (allowList?.userIds.length ?? 0),
    }),
    toolsets: ctx.settings.toolsets,
    tools: Object.freeze(enabledTools(ctx).map((tool) => tool.name)),
  });
}

async function realRoot(settings: ServerSettings): Promise<string> {
  try {
    return await resolveRoot(settings.root);
  } catch {
    throw new ValidationError('Invalid configuration: the root must be an existing directory', [
      { path: ['root'], message: 'root must be an existing directory (MYNA_MCP_ROOT, --root)' },
    ]);
  }
}
