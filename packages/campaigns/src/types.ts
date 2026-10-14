import type {
  CloudApiClientOptions,
  ErrorCategory,
  Pricing,
  SendTarget,
  TemplateButtonInput,
  TemplateHeaderInput,
} from '@mynakit/cloud-api';
import type { z } from 'zod';
import type { CampaignQueue } from './queue/queue.js';
import type { CampaignInputSchema, StatusUpdateSchema } from './schemas.js';
import type { CampaignStore } from './store/store.js';

// ---------------------------------------------------------------------------
// Campaigns and runs
// ---------------------------------------------------------------------------

/**
 * What {@link CampaignRunner.create} takes: the campaign id, the phone-number id
 * to send from, an optional tenant id, the template, a JSON reference to the
 * audience, an optional start time and optional metadata.
 *
 * @useDeclaredType
 */
export type CampaignInput = z.input<typeof CampaignInputSchema>;

/**
 * The template a campaign sends: `name` and `language`, plus either values for
 * the `header`, `body` and `buttons` (cloud-api's `TemplateHeaderInput` and
 * `TemplateButtonInput`), which each recipient may replace field by field, or
 * Meta's `components` array, sent as given.
 */
export type CampaignTemplate = z.output<typeof CampaignInputSchema>['template'];

/**
 * One recipient: a phone number in `to` or a business-scoped user id in
 * `recipient`, exactly one (cloud-api's `SendTarget`), an optional `key`
 * (default: the digits of `to`, or `recipient` whole), and optional `header`,
 * `body` and `buttons` values that replace the campaign's.
 *
 * When both the phone number and the user id are known, send by phone: it
 * keeps the user inside Meta's 30-day window, so later webhooks keep carrying
 * the number. Give a contact id as `key` either way.
 */
export type CampaignRecipient = SendTarget & {
  /** A stable key for the recipient. Default: the digits of `to`, or `recipient` whole. */
  key?: string | undefined;
  /** Replaces the campaign's header value for this recipient. */
  header?: TemplateHeaderInput | undefined;
  /** Replaces the campaign's body values: a list in order, or an object keyed by name. */
  body?: string[] | Record<string, string> | undefined;
  /** Replaces the campaign's button values for this recipient. */
  buttons?: TemplateButtonInput[] | undefined;
};

/**
 * The recipients of a campaign: how many there are, and the recipients
 * themselves, in a stable order. The runner reads an audience from the start
 * on every pass, so `[Symbol.asyncIterator]()` must start over each time it is
 * called. `count()` is used for progress and the `reserve` hook; a count that
 * differs from what the iterator yields does not block completion.
 */
export interface Audience {
  /** How many recipients the audience holds. */
  count(): number | Promise<number>;
  /** The recipients, from the first. */
  [Symbol.asyncIterator](): AsyncIterator<CampaignRecipient>;
}

/** Where a run is. `completed` and `cancelled` are final. */
export type RunStatus = 'scheduled' | 'running' | 'paused' | 'halted' | 'completed' | 'cancelled';

/** Why a run is paused: `pause()` was called, or Meta answered 130429 for the number. */
export type PauseReason = 'manual' | 'rate_limit';

/**
 * Why a run halted. A halted run sends nothing until `resume()`.
 *
 * - `error`: a send or a `failed` status got an error whose action is `halt-run`
 * - `rate_limited`: too many rate-limit pauses in a row without an accepted send
 * - `repeated_failures`: too many template or permanent failures in a row
 * - `audience_failed`: the audience could not be resolved or read
 * - `reservation_refused`: the `reserve` hook returned `false`
 */
export type HaltReason =
  | {
      /** An error whose action is `halt-run`. */
      readonly kind: 'error';
      /** Meta's error code. */
      readonly code: number;
      /** Meta's error category, as cloud-api classifies the code. */
      readonly category: ErrorCategory;
      /** Meta's message. */
      readonly message: string;
      /** Meta's trace id, when the error had one. */
      readonly fbtraceId?: string;
    }
  | {
      /** `maxLimitPauses` rate-limit pauses in a row without an accepted send. */
      readonly kind: 'rate_limited';
    }
  | {
      /** `haltAfterFailures` template or permanent failures in a row. */
      readonly kind: 'repeated_failures';
    }
  | {
      /** The audience could not be resolved or read. */
      readonly kind: 'audience_failed';
      /** What went wrong. */
      readonly message: string;
    }
  | {
      /** The `reserve` hook returned `false`. */
      readonly kind: 'reservation_refused';
    };

/**
 * The state of a campaign's run. Times are epoch milliseconds.
 *
 * `runAttempt` goes up by one each time a run starts, and never otherwise; it is
 * 0 before the first start. `pass` is 1 when a run starts and goes up by one on
 * every `resume()`; each pass reads the audience from the start.
 *
 * `limitPauses` and `failureStreak` are kept by the store, so every process
 * reads the same values when it checks `maxLimitPauses` and `haltAfterFailures`.
 */
export interface RunState {
  /** Where the run is. */
  readonly status: RunStatus;
  /** The run attempt, from 1 once started. Every job id, record and callback data carries it. */
  readonly runAttempt: number;
  /** The pass of the run attempt, from 1 once started. */
  readonly pass: number;
  /**
   * Rate-limit pauses in a row in this run attempt: one more on every
   * `pause-for-limit`, unchanged when a rate-limit pause ends by itself, and
   * back to 0 on every send recorded `sent`, and when the run starts or is
   * resumed by `resume()`. So it counts pauses without an accepted send between
   * them.
   */
  readonly limitPauses: number;
  /**
   * Failures in a row that count toward the repeated-failure breaker, in this
   * run attempt: one more on every send-side change to `failed` marked
   * `countsTowardBreaker` (template and permanent errors, and invalid values),
   * back to 0 on every send recorded `sent` and when the run starts. Other
   * changes, recipient-category failures included, leave it unchanged.
   */
  readonly failureStreak: number;
  /** Why the run is paused, while it is `paused`. */
  readonly pauseReason?: PauseReason;
  /** When a rate-limit pause ends, while the run is paused for a rate limit. */
  readonly resumeAt?: number;
  /** Why the run halted, while it is `halted`. */
  readonly haltReason?: HaltReason;
  /** The audience's `count()` for the current pass, once read. */
  readonly total?: number;
  /** When the campaign was created. */
  readonly createdAt: number;
  /** When the campaign is due to start, when it was created with a `startAt`. */
  readonly startAt?: number;
  /** When the run started. */
  readonly startedAt?: number;
  /** When the run was last paused. */
  readonly pausedAt?: number;
  /** When the run last halted. */
  readonly haltedAt?: number;
  /** When the run completed. */
  readonly completedAt?: number;
  /** When the campaign was cancelled. */
  readonly cancelledAt?: number;
  /** When the run state last changed. */
  readonly updatedAt: number;
}

/**
 * Counters of the current run attempt.
 *
 * `sent + failed + unknown + skipped ≤ queued`, with equality once nothing is
 * pending, and `read ≤ delivered ≤ sent`.
 */
export interface CampaignCounters {
  /** Recipients with a record in this attempt. */
  readonly queued: number;
  /** Recipients Meta accepted: `sent`, `delivered`, `read` or `deleted`. */
  readonly sent: number;
  /** Recipients that reached `delivered`, `read` or `deleted`. A `read` without a `delivered` counts here too. */
  readonly delivered: number;
  /** Recipients that reached `read`. */
  readonly read: number;
  /** Recipients now `failed`. */
  readonly failed: number;
  /** Recipients now `unknown`: Meta may or may not have accepted their message. */
  readonly unknown: number;
  /** Recipients now `skipped`: never sent. */
  readonly skipped: number;
}

/**
 * A stored campaign, as {@link CampaignRunner.get} returns it: the validated
 * input (with `startAt` in epoch milliseconds), the run state and the counters
 * of the current run attempt.
 */
export type Campaign = z.output<typeof CampaignInputSchema> & {
  /** The state of the run. */
  readonly run: RunState;
  /** The counters of the current run attempt. */
  readonly counters: CampaignCounters;
};

// ---------------------------------------------------------------------------
// Recipients and statuses
// ---------------------------------------------------------------------------

/**
 * Where a recipient is in a run attempt.
 *
 * - `queued`: enqueued, not claimed yet
 * - `sending`: claimed; a request may be in flight
 * - `retrying`: Meta rejected the last request with its own error object
 * - `sent`, `delivered`, `read`: accepted by Meta, then as status webhooks report
 * - `deleted`: the message was deleted after delivery; still charged
 * - `failed`: rejected for good, retries used up, or a `failed` status
 * - `unknown`: Meta may or may not have accepted it; never resent automatically
 * - `skipped`: never sent: cancelled, invalid, or no longer in the audience
 */
export type RecipientState =
  | 'queued'
  | 'sending'
  | 'retrying'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'deleted'
  | 'failed'
  | 'unknown'
  | 'skipped';

/**
 * A recipient's record in one run attempt. It holds the recipient key, never
 * the phone number. Times are epoch milliseconds.
 */
export interface RecipientRecord {
  /** The campaign id. */
  readonly campaignId: string;
  /** The run attempt. */
  readonly runAttempt: number;
  /** The recipient key. */
  readonly key: string;
  /** Where the recipient is. */
  readonly state: RecipientState;
  /** The last pass that enqueued the recipient. */
  readonly pass: number;
  /**
   * Why the recipient is `skipped`, `failed` or `unknown`:
   *
   * - skipped: `invalid_recipient`, `not_in_audience`, `cancelled`
   * - failed: `rejected` (Meta refused it for this recipient), `retries_exhausted`,
   *   `invalid_values` (cloud-api refused the template values; nothing was sent),
   *   `status_failed` (a `failed` status)
   * - unknown: `delivery_unknown` (no answer, or an answer without a message id),
   *   `found_sending` (a job ran again while the recipient was being sent),
   *   `stale_claim` (claimed longer ago than `staleClaimMs`, with no outcome)
   */
  readonly reason?:
    | 'invalid_recipient'
    | 'not_in_audience'
    | 'cancelled'
    | 'rejected'
    | 'retries_exhausted'
    | 'invalid_values'
    | 'status_failed'
    | 'delivery_unknown'
    | 'found_sending'
    | 'stale_claim';
  /** The last Meta error for this recipient, from a send or a `failed` status. */
  readonly error?: {
    /** Meta's error code. */
    readonly code: number;
    /** Meta's `error_subcode`. */
    readonly subcode?: number;
    /** Meta's error category, as cloud-api classifies the code. */
    readonly category?: ErrorCategory;
    /** Meta's message or title. */
    readonly message?: string;
    /** Meta's trace id. */
    readonly fbtraceId?: string;
  };
  /** Meta's message id, once known from the send's answer or a status. */
  readonly messageId?: string;
  /** Meta's acceptance state from the send's answer, e.g. `accepted` or `held_for_quality_assessment`. */
  readonly messageStatus?: string;
  /** The last `pricing` a status carried for the message. */
  readonly pricing?: Pricing;
  /** When the recipient was last claimed for a send. */
  readonly claimedAt?: number;
  /** When a status first put the recipient in `read`. */
  readonly readAt?: number;
  /** When the record last changed. */
  readonly updatedAt: number;
}

/** Which recipients {@link CampaignRunner.recipients} lists, and how many at a time. */
export interface ListRecipientsOptions {
  /** Only recipients in these states. Default: all. */
  readonly states?: ReadonlyArray<RecipientState> | undefined;
  /** The page size. Default 100, at most 1,000. */
  readonly limit?: number | undefined;
  /** Where to continue: the `cursor` of the previous page. */
  readonly cursor?: string | undefined;
}

/** A page of recipients, from {@link CampaignRunner.recipients} and {@link CampaignStore.listRecipients}. */
export interface ListRecipientsResult {
  /** The records of this page, ordered by key. */
  readonly recipients: ReadonlyArray<RecipientRecord>;
  /** Pass as `cursor` for the next page; absent on the last page. */
  readonly cursor?: string;
}

/**
 * A message status for {@link CampaignRunner.applyStatus}: `messageId`,
 * `status`, `timestamp`, and the optional `callbackData`, `errors` and
 * `pricing`, all taken from the status webhook as received.
 *
 * @useDeclaredType
 */
export type StatusUpdate = z.output<typeof StatusUpdateSchema>;

/**
 * What {@link CampaignRunner.applyStatus} did with a status.
 *
 * - `applied`: the recipient's state changed
 * - `unchanged`: the recipient was found, and the status changed nothing (a
 *   duplicate, a late `sent`, or a status the reducer ignores)
 * - `parked`: no callback data, and no recipient holds the message id yet; it
 *   is applied when a send records that id, or dropped after a while
 * - `ignored`: not a campaign message (foreign callback data), or a campaign or
 *   run attempt the store does not hold. Nothing was written.
 */
export interface ApplyStatusResult {
  /** What happened. */
  readonly outcome: 'applied' | 'unchanged' | 'parked' | 'ignored';
  /** The campaign the status belongs to, when found. */
  readonly campaignId?: string;
  /** The recipient the status belongs to, when found. */
  readonly recipientKey?: string;
  /** The recipient's state after the status, when found. */
  readonly state?: RecipientState;
}

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

/**
 * What the runner does after a failed send.
 *
 * - `retry`: send to this recipient again after a backoff
 * - `fail-recipient`: record the recipient `failed` and go on
 * - `halt-run`: halt the run; the recipient goes back to `retrying`
 * - `pause-for-limit`: pause the run and the number's bucket until the limit clears
 * - `delivery-unknown`: Meta may have accepted it; record `unknown`, never resend
 */
export type SendAction =
  | 'retry'
  | 'fail-recipient'
  | 'halt-run'
  | 'pause-for-limit'
  | 'delivery-unknown';

/** What {@link classifyOutcome} decided about an error. */
export interface OutcomeDecision {
  /** What to do. */
  readonly action: SendAction;
  /** Meta's error code, when the error carried one. */
  readonly code?: number;
  /** Meta's error subcode, when the error carried one. */
  readonly subcode?: number;
  /** Meta's error category, as cloud-api classifies the code. */
  readonly category?: ErrorCategory;
  /** The wait Meta asked for with `Retry-After`, copied from the error. */
  readonly retryAfterMs?: number;
  /**
   * Whether the decision counts toward the repeated-failure breaker: a
   * `fail-recipient` in the `template` or `permanent` category, or from a
   * `ValidationError`.
   */
  readonly breaker: boolean;
}

/** Options for {@link classifyOutcome}. */
export interface ClassifyOutcomeOptions {
  /**
   * Actions that replace the defaults for some codes, keyed by code (`131026`)
   * or by code and subcode (`'100/33'`). See {@link DEFAULT_CODE_ACTIONS}.
   */
  readonly actions?: Readonly<Record<string, SendAction>> | undefined;
}

// ---------------------------------------------------------------------------
// Events and hooks
// ---------------------------------------------------------------------------

/** Progress of a run, for {@link CampaignHooks.onProgress}. */
export interface ProgressEvent {
  /** The campaign id. */
  readonly campaignId: string;
  /** The run attempt. */
  readonly runAttempt: number;
  /** The run's status. */
  readonly status: RunStatus;
  /** The audience count of the current pass, once read. */
  readonly total?: number;
  /** The counters of the run attempt. */
  readonly counters: CampaignCounters;
  /**
   * True while this process paces its sends from the token bucket's
   * in-process fallback, because the shared bucket (Redis) failed or missed
   * its deadline. Sends go on at the fallback's reduced rate; `onError` was
   * told once when the outage began.
   */
  readonly degraded: boolean;
}

/** A recipient's new state, for {@link CampaignHooks.onRecipientOutcome}. */
export interface RecipientOutcomeEvent {
  /** The campaign id. */
  readonly campaignId: string;
  /** The tenant id, when the campaign has one. */
  readonly tenantId?: string;
  /** The run attempt. */
  readonly runAttempt: number;
  /** The recipient key. */
  readonly recipientKey: string;
  /** The recipient's state before the change, `null` when it had no record. */
  readonly previous: RecipientState | null;
  /** The recipient's new state. */
  readonly state: RecipientState;
  /** What caused the change: a send, a status webhook, or the run itself (cancel, a pass, the sweep). */
  readonly source: 'send' | 'status' | 'run';
  /** Why, for `skipped`, `failed` and `unknown`. */
  readonly reason?: RecipientRecord['reason'];
  /** Meta's message id, once known. */
  readonly messageId?: string;
  /** Meta's acceptance state from the send's answer, e.g. `held_for_quality_assessment`. */
  readonly messageStatus?: string;
  /** The decision taken on the send's error, when there was one. */
  readonly decision?: OutcomeDecision;
  /** The error itself, when there was one. */
  readonly error?: unknown;
}

/** A run status change, for {@link CampaignHooks.onRunStateChange}. */
export interface RunStateChangeEvent {
  /** The campaign id. */
  readonly campaignId: string;
  /** The status before. */
  readonly from: RunStatus;
  /** The status after. */
  readonly to: RunStatus;
  /** The whole run state after the change. */
  readonly run: RunState;
}

/** What {@link CampaignHooks.reserve} gets, once per start, before the first send. */
export interface ReserveInput {
  /** The campaign id. */
  readonly campaignId: string;
  /** The tenant id, when the campaign has one. */
  readonly tenantId?: string;
  /** The phone-number id the campaign sends from. */
  readonly phoneNumberId: string;
  /** The run attempt being started. */
  readonly runAttempt: number;
  /** The audience's `count()`. */
  readonly count: number;
}

/**
 * What {@link CampaignHooks.settle} gets, once per recipient: `delivered` to
 * charge (with the last `pricing` Meta sent), `failed` or `skipped` to release.
 * `campaignId`, `runAttempt` and `recipientKey` together are a stable key for
 * an idempotent ledger entry.
 */
export interface SettleInput {
  /** The campaign id. */
  readonly campaignId: string;
  /** The tenant id, when the campaign has one. */
  readonly tenantId?: string;
  /** The phone-number id the campaign sends from. */
  readonly phoneNumberId: string;
  /** The run attempt. */
  readonly runAttempt: number;
  /** The recipient key. */
  readonly recipientKey: string;
  /** `delivered` to charge; `failed` or `skipped` to release. */
  readonly outcome: 'delivered' | 'failed' | 'skipped';
  /** Meta's message id, when the message was accepted. */
  readonly messageId?: string;
  /** The last `pricing` Meta sent for the message. Bill on `type` and `billable`, not on `category` alone. */
  readonly pricing?: Pricing;
}

/** A problem the runner reports to {@link CampaignHooks.onError} instead of failing the run. */
export interface CampaignErrorEvent {
  /**
   * Where it happened: a hook that threw or timed out, the token bucket
   * answering from its in-process fallback, a job that failed, or the tick.
   */
  readonly source: 'hook' | 'bucket' | 'job' | 'tick';
  /** The hook, when `source` is `hook`. */
  readonly hook?: 'onProgress' | 'onRecipientOutcome' | 'onRunStateChange' | 'reserve' | 'settle';
  /** The campaign, when known. */
  readonly campaignId?: string;
  /** The error. */
  readonly error: unknown;
}

/**
 * Callbacks the runner calls after the store write that caused them, in the
 * process that made the write. Each is awaited for at most `hookTimeoutMs`; a
 * throw or a timeout goes to `onError`, and the run goes on. Every process that
 * runs a worker or calls `applyStatus` should configure the same hooks.
 */
export interface CampaignHooks {
  /** Progress, at most once per campaign per `progressIntervalMs` per process, and on every run status change. */
  onProgress?: ((event: ProgressEvent) => void | Promise<void>) | undefined;
  /** A recipient's state changed. */
  onRecipientOutcome?: ((event: RecipientOutcomeEvent) => void | Promise<void>) | undefined;
  /** The run's status changed. */
  onRunStateChange?: ((event: RunStateChangeEvent) => void | Promise<void>) | undefined;
  /**
   * Once per start, before the first send, with the audience count. Return
   * `false` to refuse the start: the run halts (`reservation_refused`). A throw
   * or a timeout does not refuse it.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: a hook that returns nothing accepts the start.
  reserve?: ((input: ReserveInput) => boolean | void | Promise<boolean | void>) | undefined;
  /** Once per recipient, when it first reaches `delivered`, `failed` or `skipped`. */
  settle?: ((input: SettleInput) => void | Promise<void>) | undefined;
  /** A hook failure, a degraded rate limiter, or a job error. Errors thrown here are ignored. */
  onError?: ((event: CampaignErrorEvent) => void | Promise<void>) | undefined;
}

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

/**
 * One token from each named bucket, all or none. Each bucket is sized by the
 * request, so one {@link TokenBucket} serves numbers of different throughput.
 */
export interface TokenRequest {
  /** The buckets to take from. */
  readonly buckets: ReadonlyArray<{
    /** The bucket key, e.g. `number:{phoneNumberId}` or `tenant:{tenantId}`. */
    readonly key: string;
    /** The most tokens the bucket holds. */
    readonly capacity: number;
    /** Tokens added per second. */
    readonly refillPerSecond: number;
  }>;
}

/** The answer to a {@link TokenRequest}. */
export interface TakeResult {
  /** Whether a token was taken from every bucket. When false, none was taken. */
  readonly granted: boolean;
  /** When not granted: how long until the request could succeed, in ms. 0 when granted. */
  readonly waitMs: number;
  /** True when the answer came from an in-process fallback, because the shared store failed. */
  readonly degraded: boolean;
}

/**
 * Token buckets keyed by name. The runner takes one token per send from the
 * phone number's bucket and, when configured, the tenant's. An application can
 * take from the same buckets for its own sends to the same number, since Meta
 * counts every message against the number's throughput.
 */
export interface TokenBucket {
  /** Take one token from every bucket in the request, all or none. */
  take(request: TokenRequest): Promise<TakeResult>;
  /** Grant nothing from this bucket for `durationMs`, e.g. after Meta answered 130429. */
  block(key: string, durationMs: number): Promise<void>;
}

/**
 * Throughput of the phone numbers and tenants, in messages per second. A bucket
 * of throughput `t` holds `ceil(t / 10)` tokens and refills `t − ceil(t / 10)`
 * per second, so no one-second window carries more than `t` sends.
 */
export interface RateLimitOptions {
  /**
   * Messages per second for a phone number. Default 80, Meta's default. A
   * function of the phone-number id serves numbers on a higher tier. Meta counts
   * inbound messages against the same throughput, so lower it for numbers with
   * heavy inbound traffic.
   */
  readonly throughput?: number | ((phoneNumberId: string) => number) | undefined;
  /** Messages per second for all the numbers of one tenant together. Default: no tenant limit. */
  readonly tenantThroughput?: number | ((tenantId: string) => number) | undefined;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** What a `client` resolver gets: the campaign the client is for. */
export interface ClientRef {
  /** The campaign id. */
  readonly campaignId: string;
  /** The tenant id, when the campaign has one. */
  readonly tenantId?: string;
  /** The phone-number id the campaign sends from. */
  readonly phoneNumberId: string;
}

/** Options for {@link CampaignRunner.close}. */
export interface CloseOptions {
  /** How long to wait for jobs in progress before giving up on them, in ms. Default 10 000. */
  readonly timeoutMs?: number | undefined;
}

/** Options for {@link CampaignRunner}. Defaults are in {@link DEFAULT_RUNNER_OPTIONS}. */
export interface CampaignRunnerOptions {
  /** Where campaigns, runs and recipients are kept. */
  readonly store: CampaignStore;
  /** Where jobs wait. */
  readonly queue: CampaignQueue;
  /** Token buckets for pacing. Required, so several instances cannot fall back to pacing each process alone. */
  readonly bucket: TokenBucket;
  /**
   * Client options for a campaign's phone number, or a function that returns
   * them. The runner builds one client per phone number with `retry: false`;
   * it retries by itself, by the error.
   */
  readonly client:
    | CloudApiClientOptions
    | ((ref: ClientRef) => CloudApiClientOptions | Promise<CloudApiClientOptions>);
  /** The audience of a stored campaign, from its `audience` reference. */
  readonly audience: (campaign: Campaign) => Audience | Promise<Audience>;
  /** Throughput of the numbers and tenants. */
  readonly rateLimit?: RateLimitOptions | undefined;
  /** Actions that replace the defaults for some error codes. See {@link DEFAULT_CODE_ACTIONS}. */
  readonly actions?: Readonly<Record<string, SendAction>> | undefined;
  /** Callbacks for progress, outcomes, run changes, pricing and errors. */
  readonly hooks?: CampaignHooks | undefined;
  /** Jobs each process runs at once. */
  readonly concurrency?: number | undefined;
  /** Recipients the enqueuer reads and adds per batch. */
  readonly batchSize?: number | undefined;
  /** The most recipients new to a run attempt that may be pending at once. */
  readonly maxOutstanding?: number | undefined;
  /** Attempts per send job, including the first. */
  readonly maxAttempts?: number | undefined;
  /** How often the tick starts due campaigns, ends rate-limit pauses, sweeps stale claims and checks completion, in ms. */
  readonly tickMs?: number | undefined;
  /** How long a recipient may stay `sending` before the sweep records it `unknown`, in ms. */
  readonly staleClaimMs?: number | undefined;
  /** Rate-limit pauses in a row, without an accepted send, before the run halts. */
  readonly maxLimitPauses?: number | undefined;
  /** Template or permanent failures in a row before the run halts. */
  readonly haltAfterFailures?: number | undefined;
  /** How long each hook call may take, in ms. */
  readonly hookTimeoutMs?: number | undefined;
  /** The shortest gap between two `onProgress` calls for one campaign in one process, in ms. */
  readonly progressIntervalMs?: number | undefined;
}

// ---------------------------------------------------------------------------
// Implementation options
// ---------------------------------------------------------------------------

/** Options for {@link MemoryCampaignStore}. */
export interface MemoryCampaignStoreOptions {
  /** The clock, in epoch ms. Default `Date.now`. Tests pass a clock they control. */
  readonly now?: (() => number) | undefined;
  /** How long a completed or cancelled campaign is kept, in ms. Default 30 days. */
  readonly retentionMs?: number | undefined;
  /** How long a status for an unknown message id waits for its send, in ms. Default 10 minutes. */
  readonly parkedStatusTtlMs?: number | undefined;
}

/** Options for {@link MemoryTokenBucket}. */
export interface MemoryTokenBucketOptions {
  /** The clock, in epoch ms. Default `Date.now`. Tests pass a clock they control. */
  readonly now?: (() => number) | undefined;
}
