import type { Readable, Writable } from 'node:stream';
import { format } from 'node:util';
import type { ServerRuntime } from '../context.js';
import { StdioServerTransport, serveStdio as serveSdkStdio } from '../sdk.js';

/** The streams stdio serving uses. Default: the process's stdin and stdout. */
export interface StdioStreams {
  /** Where MCP messages arrive. */
  readonly stdin: Readable;
  /** Where MCP messages go, and nothing else. */
  readonly stdout: Writable;
}

/**
 * Serve MCP over stdio until the input ends. Stdout carries only MCP messages;
 * logs go to the context's log, which writes to stderr by default.
 *
 * The protocol era is negotiated per connection: a client that opens with
 * `initialize` gets the 2025 revisions, and one that probes with
 * `server/discover` gets 2026-07-28. One SDK server is built for the
 * connection, over the shared context.
 *
 * Serving the process's own streams also sends `console.log`, `console.info`
 * and `console.debug` to stderr until the input ends, so a stray log line from
 * any module cannot corrupt the message stream. Closing the server's context
 * ends the connection as well.
 *
 * @param runtime The context to serve and the factory of SDK servers.
 * @param streams The streams to use instead of the process's.
 * @returns A promise that resolves once the input has ended or the connection was closed.
 * @throws {Error} when the server is already closed.
 */
export async function serveStdio(
  runtime: ServerRuntime,
  streams?: StdioStreams | undefined,
): Promise<void> {
  const { ctx } = runtime;
  if (ctx.closed) throw new Error('Cannot serve stdio: the server is closed');
  const restoreConsole =
    streams === undefined
      ? redirectConsole((text) => process.stderr.write(ctx.redactor.text(text)))
      : undefined;
  try {
    const transport = new ObservedStdioTransport(
      streams?.stdin ?? process.stdin,
      streams?.stdout ?? process.stdout,
    );
    const handle = serveSdkStdio(() => runtime.createSdkServer(), {
      transport,
      onerror: (error) => ctx.log.warn(`stdio: ${error.message}`),
    });
    ctx.onClose(() => handle.close());
    try {
      await transport.closed;
    } finally {
      await handle.close();
    }
  } finally {
    restoreConsole?.();
  }
}

/**
 * Send `console.log`, `console.info` and `console.debug` to `write` instead of
 * stdout, each call as one line formatted the way the console would.
 *
 * @param write Where the lines go, e.g. stderr.
 * @returns A function that puts the three methods back, unless something else
 * has replaced them since.
 */
export function redirectConsole(write: (text: string) => void): () => void {
  const saved = { log: console.log, info: console.info, debug: console.debug };
  const toWrite = (...args: unknown[]) => {
    write(`${format(...args)}\n`);
  };
  console.log = toWrite;
  console.info = toWrite;
  console.debug = toWrite;
  return () => {
    if (console.log === toWrite) console.log = saved.log;
    if (console.info === toWrite) console.info = saved.info;
    if (console.debug === toWrite) console.debug = saved.debug;
  };
}

/**
 * The SDK's stdio transport, with a promise that settles when it closes: when
 * the input ends or fails, when stdout fails, or when the connection is closed.
 */
class ObservedStdioTransport extends StdioServerTransport {
  /** Resolves once the transport has closed. */
  readonly closed: Promise<void>;
  readonly #settle: () => void;

  constructor(stdin: Readable, stdout: Writable) {
    super(stdin, stdout);
    let settle: () => void = () => {};
    this.closed = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.#settle = settle;
  }

  override async close(): Promise<void> {
    try {
      await super.close();
    } finally {
      this.#settle();
    }
  }
}
