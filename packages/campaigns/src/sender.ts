/**
 * The send step: a token, a fresh read of the run, the claim, one request, and
 * the outcome, recorded and acted on. See {@link createSendStep}.
 */
import { MetaApiError, type SentMessage, ValidationError } from '@mynakit/cloud-api';
import {
  type LimitTarget,
  type SendStep,
  type SendStepDeps,
  type SendStepFactory,
  type SendStepInput,
  sendTemplateInput,
} from './internal/contracts.js';
import { classifyOutcome } from './outcome.js';
import { isFinalAttempt } from './queue/attempts.js';
import type { JobResult } from './queue/queue.js';
import type { CampaignStore, RecipientUpdate } from './store/store.js';
import type { HaltReason, OutcomeDecision, RecipientRecord, RunState } from './types.js';

/** The waits and limits of the send step. */
export const SEND_STEP_DEFAULTS = {
  /** A token wait up to this long sleeps in the worker slot; a longer one defers the job, in ms. */
  maxTokenSleepMs: 250,
  /** The backoff floor of the first retry, in ms; it doubles with each failed attempt. */
  retryBaseMs: 1000,
  /** The longest backoff of a retry, in ms. `Retry-After` may ask for longer. */
  retryMaxMs: 60_000,
  /** The wait after the first 131056 for a recipient (4^0 s), in ms. */
  pairLimitBaseMs: 1000,
  /** The longest wait after a 131056, in ms. */
  pairLimitMaxMs: 15 * 60_000,
  /** The first rate-limit pause when Meta sends no `Retry-After`, in ms; it doubles with each pause in a row. */
  limitPauseBaseMs: 1000,
  /** The longest rate-limit pause without `Retry-After`, in ms. */
  limitPauseMaxMs: 60_000,
  /** The most random delay added to a deferred job, so deferred jobs do not all wake at once, in ms. */
  deferJitterMs: 100,
  /** How often a failed outcome write is tried again before the job fails. */
  writeRetries: 3,
  /** The wait before the first new try of an outcome write, in ms; it doubles. */
  writeRetryDelayMs: 50,
} as const;

/** Meta's pair rate limit: too many messages to one recipient in a short time. */
const PAIR_LIMIT_CODE = 131056;

const DONE: JobResult = Object.freeze({ kind: 'done' });

/**
 * The wait before retrying a send whose decision is `retry`, in ms, after
 * `attemptsMade` failed attempts.
 *
 * - 131056 (the pair limit): 4^k seconds, k being `attemptsMade` (the earlier
 *   attempts of a recipient that only ever hit the pair limit are its earlier
 *   131056s), at most 15 minutes.
 * - Anything else: a floor of 1 s doubling with each failed attempt, at most
 *   60 s, plus random jitter of up to the floor again, still at most 60 s.
 *
 * Either way the wait is at least the `Retry-After` Meta sent.
 */
export function retryDelayMs(
  decision: Pick<OutcomeDecision, 'code' | 'retryAfterMs'>,
  attemptsMade: number,
  random: () => number = Math.random,
): number {
  const retryAfterMs = decision.retryAfterMs ?? 0;
  const made = Math.max(0, Math.floor(attemptsMade));
  if (decision.code === PAIR_LIMIT_CODE) return Math.max(retryAfterMs, pairLimitDelayMs(made));
  const { retryBaseMs, retryMaxMs } = SEND_STEP_DEFAULTS;
  const floor = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(made, 16));
  const jittered = Math.min(retryMaxMs, floor + Math.floor(random() * floor));
  return Math.max(retryAfterMs, jittered);
}

/** The wait after a recipient's `earlier + 1`-th 131056: 4^earlier seconds, at most 15 minutes, in ms. */
export function pairLimitDelayMs(earlier: number): number {
  const { pairLimitBaseMs, pairLimitMaxMs } = SEND_STEP_DEFAULTS;
  return Math.min(pairLimitMaxMs, pairLimitBaseMs * 4 ** Math.min(Math.max(0, earlier), 10));
}

/**
 * How long a 130429 pauses the run and blocks the number's bucket, in ms:
 * Meta's `Retry-After` when it sent one, otherwise 1 s doubling with each
 * rate-limit pause in a row (`limitPauses`, the run's count before this one),
 * at most 60 s.
 */
export function limitPauseMs(limitPauses: number, retryAfterMs: number | undefined): number {
  if (retryAfterMs !== undefined && retryAfterMs > 0) return retryAfterMs;
  const { limitPauseBaseMs, limitPauseMaxMs } = SEND_STEP_DEFAULTS;
  return Math.min(limitPauseMaxMs, limitPauseBaseMs * 2 ** Math.min(Math.max(0, limitPauses), 16));
}

/**
 * The real {@link SendStep}. For one recipient it:
 *
 * 1. takes a token for the campaign's number (and tenant). A wait of up to
 *    250 ms sleeps in the worker slot; a longer one, or a closing runner,
 *    defers the job without spending an attempt.
 * 2. calls `checkRun()` and stops with its result unless the run is running.
 * 3. claims the recipient. Only a `claimed` recipient is sent to; one found
 *    `sending` is recorded `unknown` (`found_sending`) without a request.
 * 4. sends the template with the recipient's callback data, through the client
 *    it was given (built with `retry: false`), exactly once.
 * 5. records the outcome, and acts on the decision of {@link classifyOutcome}:
 *
 * | Outcome | Recipient | Then |
 * |---|---|---|
 * | accepted | `sent`, with the message id and Meta's `message_status` | done |
 * | `retry` | `retrying` | the job runs again after {@link retryDelayMs} |
 * | `retry` on the final attempt | `failed` (`retries_exhausted`) | done |
 * | `fail-recipient` | `failed` (`rejected`, or `invalid_values` for a `ValidationError`) | the breaker |
 * | `halt-run` | `retrying`, so a resume reaches it | the run halts with the error |
 * | `pause-for-limit` | `retrying` | the bucket is blocked and the run paused for {@link limitPauseMs}; the job is deferred to the end of the pause |
 * | `delivery-unknown` | `unknown` (`delivery_unknown`); never resent | done |
 *
 * The breaker: a `fail-recipient` that counts (`breaker: true`) raises the
 * run's `failureStreak` in the same store write; at `haltAfterFailures` the run
 * halts (`repeated_failures`). A rate-limit pause that brings the run's
 * `limitPauses` to `maxLimitPauses` halts it (`rate_limited`).
 *
 * Every failure records Meta's code, subcode, category, message and trace id,
 * never the access token. Each change goes to `RecipientEvents.changed`
 * (outcome and `settle` hooks, which never fail the job), and a change that
 * completes the run, or a pause or halt, goes to `RunEvents.changed`. An
 * outcome write that throws is tried again three times; then the job throws,
 * and its next run finds the recipient `sending` and records `unknown`.
 */
export const createSendStep: SendStepFactory = (deps) => new CampaignSendStep(deps);

type Change = NonNullable<Awaited<ReturnType<CampaignStore['updateRecipient']>>>;
type Update = Omit<RecipientUpdate, 'campaignId' | 'runAttempt' | 'key'>;

/** Why a recipient changed: the decision on the send's error, and the error. */
interface Cause {
  readonly decision: OutcomeDecision;
  readonly error: unknown;
}

class CampaignSendStep implements SendStep {
  readonly #deps: SendStepDeps;

  constructor(deps: SendStepDeps) {
    this.#deps = deps;
  }

  async send(input: SendStepInput): Promise<JobResult> {
    const waited = await this.#takeToken(input);
    if (waited !== undefined) return waited;
    const check = await input.checkRun();
    if (!check.proceed) return check.result;
    if (input.signal.aborted) return defer(Date.now());

    const claim = await input.claim();
    if (claim.outcome === 'missing' || claim.outcome === 'done') return DONE;
    const { claimedAt } = claim.record;
    if (claim.outcome === 'in-flight') {
      await this.#record(input, {
        state: 'unknown',
        reason: 'found_sending',
        from: ['sending'],
        claimedAt,
      });
      return DONE;
    }

    let sent: SentMessage;
    try {
      sent = await input.client.messages.sendTemplate(sendTemplateInput(input.campaign, input.job));
    } catch (error) {
      return this.#failed(input, check.run, claimedAt, error);
    }
    await this.#record(input, {
      state: 'sent',
      messageId: sent.id,
      ...(sent.messageStatus === undefined ? {} : { messageStatus: sent.messageStatus }),
    });
    return DONE;
  }

  /** Wait for a token: `undefined` once one is taken, or the job's result when it must wait elsewhere. */
  async #takeToken(input: SendStepInput): Promise<JobResult | undefined> {
    const { campaign, signal } = input;
    const target: LimitTarget = {
      phoneNumberId: campaign.phoneNumberId,
      ...(campaign.tenantId === undefined ? {} : { tenantId: campaign.tenantId }),
    };
    for (;;) {
      if (signal.aborted) return defer(Date.now());
      const taken = await this.#deps.limiter.take(target);
      if (taken.granted) return undefined;
      const waitMs = Math.max(1, Math.ceil(taken.waitMs));
      if (waitMs > SEND_STEP_DEFAULTS.maxTokenSleepMs) return defer(Date.now() + waitMs);
      if (!(await sleep(waitMs, signal))) return defer(Date.now());
    }
  }

  /** Record a failed send and act on its decision. */
  async #failed(
    input: SendStepInput,
    run: RunState,
    claimedAt: number | undefined,
    error: unknown,
  ): Promise<JobResult> {
    const decision = classifyOutcome(error, { actions: this.#deps.options.actions });
    const cause: Cause = { decision, error };
    const details = errorDetails(error);
    const base = {
      from: ['sending'],
      claimedAt,
      ...(details === undefined ? {} : { error: details }),
    } satisfies Partial<Update>;

    switch (decision.action) {
      case 'retry': {
        if (isFinalAttempt(input.attempt)) {
          await this.#record(
            input,
            { ...base, state: 'failed', reason: 'retries_exhausted' },
            cause,
          );
          return DONE;
        }
        const change = await this.#record(input, { ...base, state: 'retrying' }, cause);
        if (change === null) return DONE;
        return { kind: 'retry', delayMs: retryDelayMs(decision, input.attempt.attemptsMade) };
      }
      case 'fail-recipient': {
        const reason = error instanceof ValidationError ? 'invalid_values' : 'rejected';
        const change = await this.#record(
          input,
          { ...base, state: 'failed', reason, countsTowardBreaker: decision.breaker },
          cause,
        );
        if (
          change !== null &&
          decision.breaker &&
          change.failureStreak >= this.#deps.options.haltAfterFailures
        ) {
          await this.#halt(input, { kind: 'repeated_failures' });
        }
        return DONE;
      }
      case 'halt-run':
        await this.#record(input, { ...base, state: 'retrying' }, cause);
        await this.#halt(input, errorHaltReason(decision, error));
        return DONE;
      case 'pause-for-limit':
        await this.#record(input, { ...base, state: 'retrying' }, cause);
        return this.#pauseForLimit(input, run, decision);
      case 'delivery-unknown':
        await this.#record(input, { ...base, state: 'unknown', reason: 'delivery_unknown' }, cause);
        return DONE;
    }
  }

  /** Block the number's bucket and pause the run; halt it at `maxLimitPauses`. */
  async #pauseForLimit(
    input: SendStepInput,
    run: RunState,
    decision: OutcomeDecision,
  ): Promise<JobResult> {
    const { campaign, job } = input;
    const pauseMs = limitPauseMs(run.limitPauses, decision.retryAfterMs);
    const resumeAt = Date.now() + pauseMs;
    try {
      await this.#deps.limiter.block(campaign.phoneNumberId, pauseMs);
    } catch (error) {
      await this.#deps.report({ source: 'bucket', campaignId: campaign.id, error });
    }
    const paused = await this.#deps.store.transitionRun(campaign.id, {
      kind: 'pause-for-limit',
      resumeAt,
      runAttempt: job.runAttempt,
    });
    if (paused !== null) {
      await this.#deps.runs.changed(campaign.id, 'running', paused);
      if (paused.limitPauses >= this.#deps.options.maxLimitPauses) {
        await this.#halt(input, { kind: 'rate_limited' });
        return DONE;
      }
    }
    return defer(resumeAt);
  }

  /** Halt the run of the job's attempt, if it is running or paused for a rate limit. */
  async #halt(input: SendStepInput, reason: HaltReason): Promise<void> {
    const { campaign, job } = input;
    const current = await this.#deps.store.getCampaign(campaign.id);
    if (current === undefined || current.run.runAttempt !== job.runAttempt) return;
    const halted = await this.#deps.store.transitionRun(campaign.id, {
      kind: 'halt',
      reason,
      runAttempt: job.runAttempt,
    });
    if (halted !== null) await this.#deps.runs.changed(campaign.id, current.run.status, halted);
  }

  /** Write a change to the recipient and report it. `null` when the store refused it. */
  async #record(input: SendStepInput, update: Update, cause?: Cause): Promise<Change | null> {
    const { campaign, job } = input;
    const change = await this.#write({
      ...update,
      campaignId: job.campaignId,
      runAttempt: job.runAttempt,
      key: job.recipientKey,
    });
    if (change === null) return null;
    if (change.previous !== change.record.state) {
      await this.#deps.recipients.changed({
        campaign,
        previous: change.previous,
        record: change.record,
        source: 'send',
        ...(cause === undefined ? {} : { decision: cause.decision, error: cause.error }),
      });
    }
    if (change.completed) await this.#deps.runs.changed(campaign.id, 'running', change.completed);
    return change;
  }

  /** `updateRecipient`, tried again on a throw. */
  async #write(update: RecipientUpdate): Promise<Change | null> {
    const { writeRetries, writeRetryDelayMs } = SEND_STEP_DEFAULTS;
    for (let retry = 0; ; retry += 1) {
      try {
        return await this.#deps.store.updateRecipient(update);
      } catch (error) {
        if (retry >= writeRetries) throw error;
        await sleep(writeRetryDelayMs * 2 ** retry);
      }
    }
  }
}

/** Meta's error, as a recipient record keeps it; `undefined` for errors that are not Meta's. */
function errorDetails(error: unknown): RecipientRecord['error'] | undefined {
  if (!(error instanceof MetaApiError)) return undefined;
  const message = error.body?.message ?? error.message;
  return {
    code: error.code,
    ...(error.subcode === undefined ? {} : { subcode: error.subcode }),
    category: error.category,
    ...(message ? { message } : {}),
    ...(error.fbtraceId === undefined ? {} : { fbtraceId: error.fbtraceId }),
  };
}

/** The halt reason of an error whose action is `halt-run`. */
function errorHaltReason(decision: OutcomeDecision, error: unknown): HaltReason {
  const details = errorDetails(error);
  return {
    kind: 'error',
    code: decision.code ?? details?.code ?? -1,
    category: decision.category ?? 'permanent',
    message: details?.message ?? (error instanceof Error ? error.message : 'The send failed'),
    ...(details?.fbtraceId === undefined ? {} : { fbtraceId: details.fbtraceId }),
  };
}

/** Run the job again at `untilMs`, plus a little jitter, without spending an attempt. */
function defer(untilMs: number): JobResult {
  const jitter = Math.floor(Math.random() * SEND_STEP_DEFAULTS.deferJitterMs);
  return { kind: 'defer', untilMs: untilMs + jitter };
}

/** Wait `ms`; false when `signal` aborted first. */
function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
