/**
 * Defaults of the server's limits and of its HTTP transport. Times are in
 * milliseconds and sizes in bytes.
 *
 * The Graph client's timeout and retries are chosen so that one call ends
 * within the tool timeout: two attempts of 15 s with a wait of at most 5 s
 * between them take at most 35 s, under the 45 s a tool may run.
 */
export const MYNA_MCP_DEFAULTS = Object.freeze({
  /** How long one tool call may run, waiting for a free slot included. */
  toolTimeoutMs: 45_000,
  /** Timeout of each Graph API request. */
  graphTimeoutMs: 15_000,
  /** Retry policy of the Graph client. A send is still retried only after Meta's own error object. */
  graphRetry: Object.freeze({
    /** Attempts per call, the first included. */
    maxAttempts: 2,
    /** Longest wait between two attempts, a `Retry-After` included. */
    maxDelayMs: 5_000,
  }),
  /** Sends that passed the allow list, at most, in any 60 s window. */
  maxSendsPerMinute: 30,
  /** Graph calls in flight at once, across tools, resources and `doctor`. */
  maxConcurrentCalls: 4,
  /** Largest inline upload (`dataBase64`, decoded) or inline download (2 MiB). */
  maxInlineBytes: 2_097_152,
  /** Where the HTTP transport listens: loopback only. */
  httpHost: '127.0.0.1',
  /** The HTTP transport's port. */
  httpPort: 8790,
  /** The HTTP transport's path. */
  httpPath: '/mcp',
  /** Largest HTTP request body (4 MiB). */
  httpMaxBodyBytes: 4_194_304,
  /** Shortest accepted `MYNA_MCP_HTTP_TOKEN`, in characters. */
  httpTokenMinLength: 32,
  /** Templates `list_templates` returns when the call sets no `maxItems`. */
  listTemplatesMaxItems: 100,
  /** Templates the `myna://templates` resource holds at most. */
  templatesResourceMaxItems: 250,
  /** Recorded webhook files one `simulate_replay` call delivers at most. */
  replayMaxFiles: 500,
  /** Longest wait between two replayed webhooks. */
  replayMaxDelayMs: 5_000,
  /** How long a shutdown may take before the process gives up and exits 1. */
  shutdownTimeoutMs: 5_000,
} as const);
