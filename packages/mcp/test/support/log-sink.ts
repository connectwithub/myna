/** Collects the server's log lines, for passing as the `log` option. */
export interface LogSink {
  /** Every line so far, in order. */
  readonly lines: ReadonlyArray<string>;
  /** Record one line. Bound, so it can be passed as `log` directly. */
  readonly write: (line: string) => void;
  /** The lines that contain `pattern`, or match it when it is a regular expression. */
  matching(pattern: string | RegExp): string[];
  /** Forget every line so far. */
  clear(): void;
}

/** A new, empty log sink. */
export function createLogSink(): LogSink {
  const lines: string[] = [];
  return {
    lines,
    write: (line: string) => {
      lines.push(line);
    },
    matching: (pattern) =>
      lines.filter((line) =>
        typeof pattern === 'string' ? line.includes(pattern) : pattern.test(line),
      ),
    clear: () => {
      lines.length = 0;
    },
  };
}
