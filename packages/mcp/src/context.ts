import { randomBytes } from 'node:crypto';
import type { CloudApiClient } from '@mynakit/cloud-api';
import type { FakeGraphApi } from '@mynakit/cloud-api/testing';
import { type StatusLoop, WebhookSimulator } from '@mynakit/webhooks/simulator';
import type { MynaMcpMode, ServerSettings } from './config.js';
import type { ToolName } from './names.js';
import type { AnyPromptDefinition, AnyToolDefinition, ResourceDefinition } from './registry.js';
import { ToolFailure } from './results.js';
import { ConcurrencyGate, SendWindow } from './safety/gates.js';
import type { Redactor } from './safety/redact.js';
import type { McpServer } from './sdk.js';

/** Writes one log line per call, at a level, through the redactor. */
export interface Logger {
  /** Something that happened as expected, e.g. one tool call. */
  info(message: string): void;
  /** Something the user should know about, e.g. a missing allow list. */
  warn(message: string): void;
  /** Something that went wrong inside the server. */
  error(message: string): void;
}

/** Every definition a server serves, before toolsets are applied. */
export interface Catalog {
  /** The tools, in any order; registration follows `TOOL_NAMES`. */
  readonly tools: ReadonlyArray<AnyToolDefinition>;
  /** The resources, in any order; registration follows `RESOURCE_URIS`. */
  readonly resources: ReadonlyArray<ResourceDefinition>;
  /** The prompts, in any order; registration follows `PROMPT_NAMES`. */
  readonly prompts: ReadonlyArray<AnyPromptDefinition>;
}

/**
 * What every tool, resource and prompt shares for the server's lifetime: one
 * client, the dry run's fake, one simulator, the gates and the status loops.
 * In HTTP mode each request gets its own SDK server over this same context.
 */
export interface MynaContext {
  /** `live` or `dry_run`. */
  readonly mode: MynaMcpMode;
  /** The package version. */
  readonly version: string;
  /** The checked options, defaults applied. Holds the secrets: never return it. */
  readonly settings: ServerSettings;
  /** The root directory as a real path; file paths must stay inside it. */
  readonly root: string;
  /** The Graph client: the configured number in live mode, the fake in a dry run. */
  readonly client: CloudApiClient;
  /** The dry run's fake Graph API; `undefined` in live mode. */
  readonly graph: FakeGraphApi | undefined;
  /**
   * The webhook simulator, with the configured (or the fake's) ids and the first
   * phone number on the allow list as its user. Without an app secret it signs with a random
   * secret that never leaves the process: use {@link MynaContext.signingSimulator}
   * for anything that delivers.
   */
  readonly simulator: WebhookSimulator;
  /** Replaces the secrets in anything that leaves the server. */
  readonly redactor: Redactor;
  /** The server log. */
  readonly log: Logger;
  /** The server's send window. */
  readonly sendWindow: SendWindow;
  /** The slots for Graph calls in flight. */
  readonly gate: ConcurrencyGate;
  /**
   * Status loops, kept for the server's lifetime and keyed by order and target
   * URL with a space between them, e.g. `forward http://127.0.0.1:3000/webhook`.
   */
  readonly loops: Map<string, StatusLoop>;
  /** Every definition this server serves, before toolsets are applied. */
  readonly catalog: Catalog;
  /**
   * The simulator, for a call that signs a webhook.
   *
   * @throws {ToolFailure} `config`, naming `MYNA_APP_SECRET`, when no app secret is set.
   */
  signingSimulator(): WebhookSimulator;
  /** Run `task` when the server closes, before the fake stops. */
  onClose(task: () => Promise<void> | void): void;
  /** True once the server has started closing. */
  readonly closed: boolean;
}

/** The context one tool call runs with: the shared context, its tool and its cancellation signal. */
export interface ToolContext extends MynaContext {
  /** The tool being called. */
  readonly tool: ToolName;
  /** Aborts when the client cancels the call. Honour it until the Graph call starts. */
  readonly signal: AbortSignal;
}

/** The pieces a transport needs to serve a context. */
export interface ServerRuntime {
  /** The shared context. */
  readonly ctx: MynaContext;
  /** A new SDK server with every enabled definition registered over the shared context. */
  createSdkServer(): McpServer;
}

/** What {@link createContext} needs, once the client and the fake exist. */
export interface ContextParts {
  readonly settings: ServerSettings;
  readonly version: string;
  readonly root: string;
  readonly client: CloudApiClient;
  readonly graph: FakeGraphApi | undefined;
  readonly redactor: Redactor;
  readonly catalog: Catalog;
}

/** A context and the function that closes it. */
export interface OwnedContext {
  readonly ctx: MynaContext;
  /** Stop the loops, run the close tasks, then stop the fake. Safe to call twice. */
  close(): Promise<void>;
}

/** Build the shared context. */
export function createContext(parts: ContextParts): OwnedContext {
  const { settings } = parts;
  const log = createLogger(settings.log, parts.redactor);
  const appSecret = settings.appSecret;
  const simulator = new WebhookSimulator({
    appSecret: appSecret ?? randomBytes(32).toString('hex'),
    phoneNumberId: parts.client.phoneNumberId,
    businessAccountId: parts.client.businessAccountId,
    user: settings.allowList?.phones[0],
  });
  const loops = new Map<string, StatusLoop>();
  const closeTasks: Array<() => Promise<void> | void> = [];
  let closed = false;
  let closing: Promise<void> | undefined;

  const ctx: MynaContext = {
    mode: settings.mode,
    version: parts.version,
    settings,
    root: parts.root,
    client: parts.client,
    graph: parts.graph,
    simulator,
    redactor: parts.redactor,
    log,
    sendWindow: new SendWindow(settings.maxSendsPerMinute),
    gate: new ConcurrencyGate(settings.maxConcurrentCalls),
    loops,
    catalog: parts.catalog,
    signingSimulator: () => {
      if (appSecret === undefined) {
        throw new ToolFailure(
          'config',
          'Simulated webhooks are signed, and no app secret is set: set MYNA_APP_SECRET to the secret your endpoint verifies with.',
        );
      }
      return simulator;
    },
    onClose: (task) => {
      closeTasks.push(task);
    },
    get closed() {
      return closed;
    },
  };

  const close = () => {
    closing ??= (async () => {
      closed = true;
      const failures: unknown[] = [];
      const attempt = async (task: () => Promise<void> | void) => {
        try {
          await task();
        } catch (error) {
          failures.push(error);
        }
      };
      for (const loop of loops.values()) await attempt(() => loop.stop());
      loops.clear();
      for (const task of closeTasks.splice(0).reverse()) await attempt(task);
      if (parts.graph !== undefined) await attempt(() => parts.graph?.close());
      for (const failure of failures) log.error(`while closing: ${describe(failure)}`);
    })();
    return closing;
  };

  return { ctx, close };
}

/** A logger that writes `myna-mcp <level>: <message>` lines, one line each, redacted. */
export function createLogger(sink: (line: string) => void, redactor: Redactor): Logger {
  const write = (level: 'info' | 'warn' | 'error', message: string) => {
    const line = `myna-mcp ${level}: ${message.replace(/\s*\n\s*/g, ' | ')}`;
    try {
      sink(redactor.text(line));
    } catch {
      // A failing log sink must not fail the call that logs.
    }
  };
  return Object.freeze({
    info: (message: string) => write('info', message),
    warn: (message: string) => write('warn', message),
    error: (message: string) => write('error', message),
  });
}

/** An error as one line for the log: its name, message and stack. */
export function describe(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}
