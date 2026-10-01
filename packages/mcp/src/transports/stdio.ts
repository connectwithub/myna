import type { Readable, Writable } from 'node:stream';
import type { ServerRuntime } from '../context.js';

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
 * @param runtime The context to serve and the factory of SDK servers.
 * @param streams The streams to use instead of the process's.
 */
export async function serveStdio(
  _runtime: ServerRuntime,
  _streams?: StdioStreams | undefined,
): Promise<void> {
  throw new Error('not implemented yet');
}
