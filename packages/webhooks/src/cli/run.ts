/** What the CLI reads and writes, passed in so it can be tested without a process. */
export interface CliIo {
  /** Environment variables; `MYNA_APP_SECRET` is read from here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where results go. */
  readonly stdout: { write(text: string): unknown };
  /** Where usage and errors go. */
  readonly stderr: { write(text: string): unknown };
}

/**
 * Run `myna-webhooks` with the arguments after the program name. Resolves the
 * exit code: 0 when every delivery got a 2xx answer, 1 on any other answer or a
 * network error, 2 on a usage error.
 */
export function run(_argv: ReadonlyArray<string>, _io: CliIo): Promise<number> {
  throw new Error('not implemented');
}
