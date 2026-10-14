/**
 * The seams inside the runner. The send job wrapper (which reads the run,
 * fences by attempt and defers) calls a {@link SendStep}, which takes a token
 * from a {@link RateLimiter}, claims the recipient, sends and records the
 * outcome. Recipient changes go to {@link RecipientEvents} (outcome and pricing
 * hooks); run changes go to {@link RunEvents} (run state and progress hooks).
 * Each part is built by a factory from its dependencies, so a simpler part can
 * stand in for a full one in tests.
 */
import type {
  CloudApiClient,
  Pricing,
  SendTarget,
  SendTemplateInput,
  TemplateButtonInput,
  TemplateHeaderInput,
} from '@mynakit/cloud-api';
import { ValidationError } from '@mynakit/cloud-api';
import { z } from 'zod';
import { DEFAULT_RUNNER_OPTIONS } from '../defaults.js';
import { encodeCallbackData, sendJobId } from '../ids.js';
import type { AttemptCounts } from '../queue/attempts.js';
import type { JobResult, JobSpec } from '../queue/queue.js';
import {
  CampaignIdSchema,
  CampaignRecipientSchema,
  checkSendTarget,
  RecipientKeySchema,
} from '../schemas.js';
import type { CampaignStore, ClaimResult } from '../store/store.js';
import type {
  Campaign,
  CampaignErrorEvent,
  CampaignHooks,
  CampaignRunnerOptions,
  OutcomeDecision,
  RateLimitOptions,
  RecipientRecord,
  RecipientState,
  ReserveInput,
  RunState,
  RunStatus,
  SendAction,
  TakeResult,
  TokenBucket,
} from '../types.js';

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

/** The names of the runner's jobs. */
export const JOB_NAMES = { send: 'send', enqueue: 'enqueue', tick: 'tick' } as const;

/**
 * The data of a send job: the recipient, by exactly one of `to` and
 * `recipient`, and its template values. Never a token.
 */
export const SendJobDataSchema = z
  .object({
    /** The campaign id. */
    campaignId: CampaignIdSchema,
    /** The run attempt. */
    runAttempt: z.number().int().min(1),
    /** The recipient key. */
    recipientKey: RecipientKeySchema,
    /** The phone number to send to. Not with `recipient`. */
    to: z.string().min(1).optional(),
    /** The business-scoped user id to send to. Not with `to`. */
    recipient: z.string().min(1).optional(),
    /** The recipient's header value, replacing the campaign's. */
    header: CampaignRecipientSchema.shape.header,
    /** The recipient's body values, replacing the campaign's. */
    body: CampaignRecipientSchema.shape.body,
    /** The recipient's button values, replacing the campaign's. */
    buttons: CampaignRecipientSchema.shape.buttons,
  })
  .superRefine(checkSendTarget);

/** The data of a send job. */
export interface SendJobData {
  /** The campaign id. */
  readonly campaignId: string;
  /** The run attempt. */
  readonly runAttempt: number;
  /** The recipient key. */
  readonly recipientKey: string;
  /** The phone number to send to. Exactly one of `to` and `recipient`; see {@link targetOf}. */
  readonly to?: string | undefined;
  /** The business-scoped user id to send to. Exactly one of `to` and `recipient`. */
  readonly recipient?: string | undefined;
  /** The recipient's header value, replacing the campaign's. */
  readonly header?: TemplateHeaderInput | undefined;
  /** The recipient's body values, replacing the campaign's. */
  readonly body?: ReadonlyArray<string> | Readonly<Record<string, string>> | undefined;
  /** The recipient's button values, replacing the campaign's. */
  readonly buttons?: ReadonlyArray<TemplateButtonInput> | undefined;
}

/**
 * The send target of a recipient or a job: `{ to }` or `{ recipient }`,
 * whichever it holds. Rows and job data are checked for exactly one before they
 * get here, so the throw is a guard.
 *
 * @throws {ValidationError} when the value holds both or neither, with an
 *   issue on each field.
 */
export function targetOf(value: {
  readonly to?: string | undefined;
  readonly recipient?: string | undefined;
}): SendTarget {
  const { to, recipient } = value;
  if (to !== undefined && recipient === undefined) return { to };
  if (recipient !== undefined && to === undefined) return { recipient };
  const message =
    to === undefined
      ? 'expected a phone number in to or a business-scoped user id in recipient'
      : 'expected to or recipient, not both: Meta would send to to and ignore recipient';
  throw new ValidationError('A recipient needs exactly one of to and recipient', [
    { path: ['to'], message },
    { path: ['recipient'], message },
  ]);
}

/** Read a send job's data, or `undefined` when it is not a send job's. */
export function parseSendJobData(data: unknown): SendJobData | undefined {
  const result = SendJobDataSchema.safeParse(data);
  return result.success ? result.data : undefined;
}

/** The job that sends to one recipient, with the fixed id `s|{campaignId}|{runAttempt}|{recipientKey}`. */
export function sendJob(data: SendJobData, attempts: number): JobSpec {
  const id = sendJobId({
    campaignId: data.campaignId,
    runAttempt: data.runAttempt,
    recipientKey: data.recipientKey,
  });
  const jobData: Record<string, unknown> = {
    campaignId: data.campaignId,
    runAttempt: data.runAttempt,
    recipientKey: data.recipientKey,
    ...targetOf(data),
  };
  if (data.header !== undefined) jobData.header = data.header;
  if (data.body !== undefined) jobData.body = data.body;
  if (data.buttons !== undefined) jobData.buttons = data.buttons;
  return { id, name: JOB_NAMES.send, data: jobData, attempts };
}

/**
 * The `sendTemplate` input for one recipient: the campaign's template with the
 * recipient's values in place of the campaign's, field by field, and the
 * callback data that names the recipient.
 *
 * @throws {ValidationError} when the recipient has values but the campaign
 *   sends Meta's `components` array, which they cannot be merged into, or when
 *   the job does not hold exactly one of `to` and `recipient`.
 */
export function sendTemplateInput(
  campaign: Pick<Campaign, 'template'>,
  job: SendJobData,
): SendTemplateInput {
  const { template } = campaign;
  const callbackData = encodeCallbackData({
    campaignId: job.campaignId,
    runAttempt: job.runAttempt,
    recipientKey: job.recipientKey,
  });
  const base = {
    ...targetOf(job),
    name: template.name,
    language: template.language,
    callbackData,
  };
  if (template.components !== undefined) {
    const values = (['header', 'body', 'buttons'] as const).filter((f) => job[f] !== undefined);
    if (values.length > 0) {
      throw new ValidationError(
        'Recipient values need a campaign template with header, body or buttons values',
        values.map((field) => ({
          path: [field],
          message: 'not allowed with a template that sends components',
        })),
      );
    }
    return { ...base, components: template.components };
  }
  return {
    ...base,
    header: job.header ?? template.header,
    body: job.body ?? template.body,
    buttons: job.buttons ?? template.buttons,
  };
}

// ---------------------------------------------------------------------------
// Runner options
// ---------------------------------------------------------------------------

/** The runner's options with every default applied. */
export interface ResolvedRunnerOptions {
  /** Jobs run at once per process. */
  readonly concurrency: number;
  /** Recipients per enqueue batch. */
  readonly batchSize: number;
  /** The most new recipients pending at once. */
  readonly maxOutstanding: number;
  /** Attempts per send job. */
  readonly maxAttempts: number;
  /** Tick interval, in ms. */
  readonly tickMs: number;
  /** Claim age after which the sweep records `unknown`, in ms. */
  readonly staleClaimMs: number;
  /** Rate-limit pauses in a row before the run halts. */
  readonly maxLimitPauses: number;
  /** Counted failures in a row before the run halts. */
  readonly haltAfterFailures: number;
  /** Time limit of a hook call, in ms. */
  readonly hookTimeoutMs: number;
  /** Shortest gap between two progress calls, in ms. */
  readonly progressIntervalMs: number;
  /** Throughput of the numbers and tenants. */
  readonly rateLimit: RateLimitOptions;
  /** Per-code action overrides. */
  readonly actions: Readonly<Record<string, SendAction>>;
  /** The hooks; `{}` when none. */
  readonly hooks: CampaignHooks;
}

const positiveInt = z.number().int().min(1);
const nonNegativeInt = z.number().int().min(0);
const throughput = z.union([
  z.number().positive(),
  z.custom<(id: string) => number>((value) => typeof value === 'function', 'expected a function'),
]);
const SendActionSchema = z.enum([
  'retry',
  'fail-recipient',
  'halt-run',
  'pause-for-limit',
  'delivery-unknown',
]);

/** The numeric and table options, checked before a runner does anything. */
const RunnerOptionsSchema = z.object({
  concurrency: positiveInt.optional(),
  batchSize: positiveInt.optional(),
  maxOutstanding: positiveInt.optional(),
  maxAttempts: positiveInt.optional(),
  tickMs: positiveInt.optional(),
  staleClaimMs: positiveInt.optional(),
  maxLimitPauses: positiveInt.optional(),
  haltAfterFailures: positiveInt.optional(),
  hookTimeoutMs: positiveInt.optional(),
  progressIntervalMs: nonNegativeInt.optional(),
  rateLimit: z
    .object({ throughput: throughput.optional(), tenantThroughput: throughput.optional() })
    .optional(),
  actions: z.record(z.string().regex(/^\d+(\/\d+)?$/), SendActionSchema).optional(),
});

/**
 * Check the runner's options and apply the defaults.
 *
 * @throws {ValidationError} when an option is out of range.
 */
export function resolveRunnerOptions(options: CampaignRunnerOptions): ResolvedRunnerOptions {
  const result = RunnerOptionsSchema.safeParse(options);
  if (!result.success) {
    throw new ValidationError(
      'Invalid campaign runner options',
      result.error.issues.map((i) => ({ path: i.path, message: i.message })),
    );
  }
  const d = DEFAULT_RUNNER_OPTIONS;
  return {
    concurrency: options.concurrency ?? d.concurrency,
    batchSize: options.batchSize ?? d.batchSize,
    maxOutstanding: options.maxOutstanding ?? d.maxOutstanding,
    maxAttempts: options.maxAttempts ?? d.maxAttempts,
    tickMs: options.tickMs ?? d.tickMs,
    staleClaimMs: options.staleClaimMs ?? d.staleClaimMs,
    maxLimitPauses: options.maxLimitPauses ?? d.maxLimitPauses,
    haltAfterFailures: options.haltAfterFailures ?? d.haltAfterFailures,
    hookTimeoutMs: options.hookTimeoutMs ?? d.hookTimeoutMs,
    progressIntervalMs: options.progressIntervalMs ?? d.progressIntervalMs,
    rateLimit: options.rateLimit ?? {},
    actions: options.actions ?? {},
    hooks: options.hooks ?? {},
  };
}

// ---------------------------------------------------------------------------
// The send step
// ---------------------------------------------------------------------------

/** What a fresh read of the run says: go on with the send, or end the job with this result. */
export type RunCheck =
  | {
      /** The run is `running` in the job's attempt: claim and send. */
      readonly proceed: true;
      /** The run as read. */
      readonly run: RunState;
    }
  | {
      /** Do not send; return this result from the job. */
      readonly proceed: false;
      /** `done` (stale attempt, paused, halted, cancelled, completed) or `defer` (rate-limit pause). */
      readonly result: JobResult;
    };

/** What the send job wrapper hands the send step, after its own run check. */
export interface SendStepInput {
  /** The job's data. */
  readonly job: SendJobData;
  /** The campaign as read by the wrapper: template, phone-number id, tenant id. */
  readonly campaign: Campaign;
  /** The client for the campaign's phone number, built with `retry: false`. */
  readonly client: CloudApiClient;
  /** The job's attempt counts; see `isFinalAttempt`. */
  readonly attempt: AttemptCounts;
  /** Aborted when the runner is closing: defer instead of waiting for a token. */
  readonly signal: AbortSignal;
  /**
   * Read the run again. The step calls it after the token is granted and right
   * before the claim, so a pause, halt or cancel stops the send. On a
   * `cancelled` run it records the recipient `skipped` before answering.
   */
  checkRun(): Promise<RunCheck>;
  /** Claim the recipient (see {@link CampaignStore.claimRecipient}). */
  claim(): Promise<ClaimResult>;
}

/**
 * Sends to one recipient: token, `checkRun`, `claim`, `sendTemplate` with the
 * callback data, then the outcome is recorded. Only a `claimed` recipient is
 * sent to. A recipient found `sending` is recorded `unknown` without a request.
 */
export interface SendStep {
  /** Run the step; the result goes back to the queue. */
  send(input: SendStepInput): Promise<JobResult>;
}

/** What a send step is built from. */
export interface SendStepDeps {
  /** The store. */
  readonly store: CampaignStore;
  /** Pacing. */
  readonly limiter: RateLimiter;
  /** Outcome and pricing hooks. */
  readonly recipients: RecipientEvents;
  /** Run state and progress hooks. */
  readonly runs: RunEvents;
  /** The runner's options. */
  readonly options: ResolvedRunnerOptions;
  /** Report a problem to `onError` without failing the job. */
  readonly report: (event: CampaignErrorEvent) => Promise<void>;
}

/** Builds a {@link SendStep}. */
export type SendStepFactory = (deps: SendStepDeps) => SendStep;

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

/** Who a send is paced for: the phone number, and the tenant when the campaign has one. */
export interface LimitTarget {
  /** The phone-number id. */
  readonly phoneNumberId: string;
  /** The tenant id. */
  readonly tenantId?: string | undefined;
}

/**
 * Pacing for sends: one token from the number's bucket and, when a tenant
 * limit applies, the tenant's, all or none. Built on a {@link TokenBucket} with
 * bucket sizes from {@link RateLimitOptions}.
 */
export interface RateLimiter {
  /** Take a token for one send. */
  take(target: LimitTarget): Promise<TakeResult>;
  /** Grant nothing for this phone number for `durationMs`, after a 130429. */
  block(phoneNumberId: string, durationMs: number): Promise<void>;
  /**
   * Whether the last take was answered by the bucket's in-process fallback
   * (`degraded`), because the shared bucket failed. Reported in progress
   * events; absent means false.
   */
  readonly degraded?: boolean | undefined;
}

/** What a rate limiter is built from. */
export interface RateLimiterDeps {
  /** The runner's bucket. */
  readonly bucket: TokenBucket;
  /** Throughput of the numbers and tenants. */
  readonly rateLimit: RateLimitOptions;
  /** Report a problem (a degraded bucket) to `onError`. */
  readonly report: (event: CampaignErrorEvent) => Promise<void>;
}

/** Builds a {@link RateLimiter}. */
export type RateLimiterFactory = (deps: RateLimiterDeps) => RateLimiter;

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** A recipient change that a process made, for {@link RecipientEvents.changed}. */
export interface RecipientChangeEvent {
  /** The campaign. */
  readonly campaign: Pick<Campaign, 'id' | 'phoneNumberId' | 'tenantId'>;
  /** The state before, `null` when there was no record. */
  readonly previous: RecipientState | null;
  /** The record after. */
  readonly record: RecipientRecord;
  /** What caused it. */
  readonly source: 'send' | 'status' | 'run';
  /** The `pricing` of the status that caused it, if any. */
  readonly pricing?: Pricing | undefined;
  /** The decision on the send's error, if any. */
  readonly decision?: OutcomeDecision | undefined;
  /** The send's error, if any. */
  readonly error?: unknown;
}

/**
 * The recipient hooks. `changed` calls `onRecipientOutcome`, and `settle` when
 * the change is the recipient's first `delivered` (charge, with the record's
 * last pricing), `failed` or `skipped` (release): that is, when the change
 * raises the `delivered`, `failed` or `skipped` counter. `reserve` calls the
 * `reserve` hook and answers false only when the hook returned `false`.
 */
export interface RecipientEvents {
  /** A recipient changed. Never throws. */
  changed(event: RecipientChangeEvent): Promise<void>;
  /** Ask the `reserve` hook. Never throws. */
  reserve(input: ReserveInput): Promise<boolean>;
}

/** What recipient events are built from. */
export interface RecipientEventsDeps {
  /** The hooks and their time limit. */
  readonly options: Pick<ResolvedRunnerOptions, 'hooks' | 'hookTimeoutMs'>;
}

/** Builds {@link RecipientEvents}. */
export type RecipientEventsFactory = (deps: RecipientEventsDeps) => RecipientEvents;

/** The run hooks: `onRunStateChange`, and `onProgress` on every change. Implemented by the runner. */
export interface RunEvents {
  /** The run changed status from `from` to `run.status` in this process. Never throws. */
  changed(campaignId: string, from: RunStatus, run: RunState): Promise<void>;
}
