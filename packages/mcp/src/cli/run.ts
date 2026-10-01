import type { Readable, Writable } from 'node:stream';

/** The signals the CLI shuts down on. */
export type ShutdownSignal = 'SIGINT' | 'SIGTERM';

/** Where the CLI hears about signals, e.g. `process`. */
export interface SignalSource {
  /** Start listening for `signal`. */
  on(signal: ShutdownSignal, listener: () => void): unknown;
  /** Stop listening for `signal`. */
  off(signal: ShutdownSignal, listener: () => void): unknown;
}

/** Everything the CLI touches outside itself, so tests can run it in process. */
export interface CliIo {
  /** Environment variables. Secrets are read only from here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where MCP messages arrive in stdio mode. */
  readonly stdin: Readable;
  /** Where MCP messages go in stdio mode, and the output of `--help` and `--version`. */
  readonly stdout: Writable;
  /** Where logs, usage and errors go. */
  readonly stderr: { write(text: string): unknown };
  /** SIGINT and SIGTERM. */
  readonly signals: SignalSource;
}

/**
 * Run `myna-mcp` with `argv` (without the node binary and script) and resolve
 * with the exit code: 0 after a clean shutdown, 1 on a runtime failure, 2 on a
 * usage or configuration error.
 */
export async function run(_argv: ReadonlyArray<string>, _io: CliIo): Promise<number> {
  throw new Error('not implemented yet');
}
