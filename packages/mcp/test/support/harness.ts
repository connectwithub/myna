import {
  type CallToolResult,
  Client,
  type GetPromptResult,
  type ReadResourceResult,
} from '@modelcontextprotocol/client';
import {
  type FakeGraphApi,
  type FakeGraphApiOptions,
  startFakeGraphApi,
} from '@mynakit/cloud-api/testing';
import type { MynaMcpServerOptions } from '../../src/config.js';
import type { Catalog, ServerRuntime } from '../../src/context.js';
import { InMemoryTransport, type StdioServerHandle, serveStdio } from '../../src/sdk.js';
import { type MynaMcpServer, startServer } from '../../src/server.js';
import { createLogSink, type LogSink } from './log-sink.js';

/** How to start a harness. Everything is optional: the default is a dry run. */
export interface HarnessOptions {
  /** Live mode against a fake Graph API the harness starts, instead of the dry run's own. */
  readonly live?: boolean;
  /** Options of that fake (live mode only). */
  readonly fake?: FakeGraphApiOptions;
  /** Server options, merged over the mode's defaults; an `undefined` value removes a default. */
  readonly server?: MynaMcpServerOptions;
  /** Serve these definitions instead of the package's, e.g. synthetic tools. */
  readonly catalog?: Catalog;
  /**
   * The protocol era the client negotiates. `modern` (the default) goes through
   * the SDK's era-negotiating stdio entry; `legacy` connects the client to
   * `myna.server` directly, with the 2025 handshake.
   */
  readonly era?: 'modern' | 'legacy';
}

/** One tool call's result, with its parts picked out. */
export interface CallOutcome {
  /** The result as the client returned it. */
  readonly result: CallToolResult;
  /** `result.isError === true`. */
  readonly isError: boolean;
  /** `result.structuredContent`. */
  readonly structured: Record<string, unknown> | undefined;
  /** The text of `content[0]`. */
  readonly summary: string;
  /** `content[1]`'s text, parsed as JSON; `undefined` when there is none. */
  readonly json: unknown;
}

/** A server and an SDK client connected over the SDK's in-memory transport. */
export interface Harness {
  /** The SDK client. */
  readonly client: Client;
  /** The server under test. */
  readonly myna: MynaMcpServer;
  /** The server's context and SDK server factory. */
  readonly runtime: ServerRuntime;
  /** The fake Graph API on the far side: the dry run's own, or the one the harness started. */
  readonly graph: FakeGraphApi;
  /** The server's log. */
  readonly logs: LogSink;
  /** Call a tool. Never throws for an error result; a protocol error rejects. */
  call(name: string, args?: Record<string, unknown>): Promise<CallOutcome>;
  /** Read a resource. */
  readResource(uri: string): Promise<ReadResourceResult>;
  /** Get a prompt. */
  getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult>;
  /** Close the client, the server and the harness's fake. */
  close(): Promise<void>;
}

/**
 * Start a server and connect an SDK client to it in process. A dry run by
 * default; with `live: true`, live mode against a fake Graph API the harness
 * starts, with that fake's token, ids and base URL.
 */
export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const logs = createLogSink();
  const liveGraph = options.live === true ? await startFakeGraphApi(options.fake) : undefined;
  const defaults: MynaMcpServerOptions =
    liveGraph === undefined
      ? { dryRun: true, log: logs.write }
      : {
          accessToken: liveGraph.accessToken,
          phoneNumberId: liveGraph.phoneNumberId,
          businessAccountId: liveGraph.businessAccountId,
          baseUrl: liveGraph.baseUrl,
          log: logs.write,
        };
  let started: Awaited<ReturnType<typeof startServer>>;
  try {
    started = await startServer({ ...defaults, ...options.server }, options.catalog);
  } catch (error) {
    await liveGraph?.close();
    throw error;
  }
  const { server: myna, runtime } = started;
  const graph = liveGraph ?? myna.graph;
  if (graph === undefined) throw new Error('A dry-run server has a fake Graph API');

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let stdio: StdioServerHandle | undefined;
  const modern = options.era !== 'legacy';
  if (modern) {
    stdio = serveStdio(() => runtime.createSdkServer(), { transport: serverTransport });
  } else {
    await myna.server.connect(serverTransport);
  }
  const client = new Client(
    { name: 'myna-test-client', version: '0.0.0' },
    modern ? { versionNegotiation: { mode: 'auto' } } : {},
  );
  await client.connect(clientTransport);

  return {
    client,
    myna,
    runtime,
    graph,
    logs,
    call: async (name, args = {}) => outcomeOf(await client.callTool({ name, arguments: args })),
    readResource: (uri) => client.readResource({ uri }),
    getPrompt: (name, args = {}) => client.getPrompt({ name, arguments: args }),
    close: async () => {
      await client.close();
      await stdio?.close();
      await myna.close();
      await liveGraph?.close();
    },
  };
}

/** Pick the parts out of a tool result. */
export function outcomeOf(result: CallToolResult): CallOutcome {
  const texts = result.content.map((block) => (block.type === 'text' ? block.text : undefined));
  const jsonText = texts[1];
  return {
    result,
    isError: result.isError === true,
    structured: result.structuredContent as Record<string, unknown> | undefined,
    summary: texts[0] ?? '',
    json: jsonText === undefined ? undefined : JSON.parse(jsonText),
  };
}
