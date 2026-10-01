import type { ErrorCategory } from '@mynakit/cloud-api';
import type { SendAction } from './types.js';

/**
 * The defaults of {@link CampaignRunnerOptions}. `throughput` is the default of
 * `rateLimit.throughput`.
 */
export const DEFAULT_RUNNER_OPTIONS = {
  /** Jobs each process runs at once: about the requests in flight that 80 messages per second need. */
  concurrency: 25,
  /** Recipients the enqueuer reads and adds per batch. */
  batchSize: 500,
  /** The most recipients new to a run attempt that may be pending at once. */
  maxOutstanding: 2000,
  /** Attempts per send job, including the first. */
  maxAttempts: 5,
  /** Tick interval in ms. */
  tickMs: 5000,
  /** A recipient `sending` for longer than this (10 minutes) is recorded `unknown` by the sweep. */
  staleClaimMs: 10 * 60 * 1000,
  /** Rate-limit pauses in a row, without an accepted send, before the run halts. */
  maxLimitPauses: 8,
  /** Template or permanent failures in a row before the run halts. */
  haltAfterFailures: 50,
  /** How long each hook call may take, in ms. */
  hookTimeoutMs: 5000,
  /** The shortest gap between two `onProgress` calls per campaign and process, in ms. */
  progressIntervalMs: 1000,
  /** Messages per second per phone number: Meta's default throughput. */
  throughput: 80,
} as const;

/**
 * The action for each Meta error code that does not follow its category's
 * default, keyed by code, or by code and subcode as `'100/33'`. Pass `actions`
 * to the runner to replace any of them.
 *
 * | Codes | Action | Why |
 * |---|---|---|
 * | 130429 | `pause-for-limit` | the number's throughput; retrying at once adds load |
 * | 131056 | `retry` | the pair limit is per recipient: retry it after 4^k seconds |
 * | 4, 80007 | `retry` | app and account call limits clear in minutes |
 * | 131048, 133016 | `halt-run` | quality or account restriction; going on harms the number |
 * | 0, 3, 10, 190, 131005 | `halt-run` | authorization: every later send fails the same way |
 * | 132000, 132001, 132015, 132016, 132068, 132069 | `halt-run` | the template, or its pausing |
 * | 132005, 132007, 132012 | `fail-recipient` | this recipient's values |
 * | 131031, 131037, 131042, 131045, 133010, 368, 100/33 | `halt-run` | the account or phone-number id cannot send |
 * | 131053 | `halt-run` | the header media cannot be fetched, and every recipient shares it |
 *
 * Other codes follow their category: `recipient` and `permanent` fail the
 * recipient, `transient` retries.
 */
export const DEFAULT_CODE_ACTIONS: Readonly<Record<string, SendAction>> = Object.freeze({
  '130429': 'pause-for-limit',
  '131056': 'retry',
  '4': 'retry',
  '80007': 'retry',
  '131048': 'halt-run',
  '133016': 'halt-run',
  '0': 'halt-run',
  '3': 'halt-run',
  '10': 'halt-run',
  '190': 'halt-run',
  '131005': 'halt-run',
  '132000': 'halt-run',
  '132001': 'halt-run',
  '132015': 'halt-run',
  '132016': 'halt-run',
  '132068': 'halt-run',
  '132069': 'halt-run',
  '132005': 'fail-recipient',
  '132007': 'fail-recipient',
  '132012': 'fail-recipient',
  '131031': 'halt-run',
  '131037': 'halt-run',
  '131042': 'halt-run',
  '131045': 'halt-run',
  '133010': 'halt-run',
  '368': 'halt-run',
  '100/33': 'halt-run',
  '131053': 'halt-run',
});

/**
 * The action for a Meta error whose code is not in {@link DEFAULT_CODE_ACTIONS}
 * or the caller's `actions`, by cloud-api's category.
 */
export const CATEGORY_ACTIONS: Readonly<Record<ErrorCategory, SendAction>> = Object.freeze({
  auth: 'halt-run',
  rate_limit: 'retry',
  template: 'halt-run',
  recipient: 'fail-recipient',
  transient: 'retry',
  permanent: 'fail-recipient',
});
