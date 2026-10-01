import { MynaError, ValidationError } from '@mynakit/cloud-api';
import { CampaignNotFoundError } from './errors.js';
import { isCampaignId } from './ids.js';
import { JOB_NAMES, resolveRunnerOptions } from './internal/contracts.js';
import { type HookContext, reportError } from './internal/hooks.js';
import type { CampaignJob, JobResult } from './queue/queue.js';
import { ClientCache } from './runner/clients.js';
import { DONE, type RunnerContext } from './runner/context.js';
import { EnqueueCursors, runEnqueueJob } from './runner/enqueue.js';
import { createRunEvents, ProgressReporter, withProgress } from './runner/events.js';
import {
  applyStatusUpdate,
  cancelCampaign,
  createCampaign,
  pauseCampaign,
  resumeCampaign,
  startCampaign,
  startIfScheduled,
} from './runner/lifecycle.js';
import { RUNNER_PARTS } from './runner/parts.js';
import { runSendJob } from './runner/send-job.js';
import { runTick } from './runner/tick.js';
import type {
  ApplyStatusResult,
  Campaign,
  CampaignInput,
  CampaignRunnerOptions,
  CloseOptions,
  ListRecipientsOptions,
  RecipientRecord,
  RunState,
  StatusUpdate,
} from './types.js';

/**
 * Runs campaigns: one approved template to a large audience, from any number
 * of processes that share a store, a queue and a token bucket. At most one
 * accepted message per recipient per run attempt; retries driven by Meta's
 * error codes; pause, resume and cancel; progress from status webhooks.
 *
 * Every process that sends calls {@link CampaignRunner.run}; any process may
 * create, control and read campaigns, and feed statuses with
 * {@link CampaignRunner.applyStatus}.
 *
 * ```ts
 * const campaigns = new CampaignRunner({
 *   store: new MemoryCampaignStore(),
 *   queue: new MemoryCampaignQueue(),
 *   bucket: new MemoryTokenBucket(),
 *   client: { accessToken, phoneNumberId },
 *   audience: (campaign) => audienceFromArray(lists.get(campaign.id) ?? []),
 * });
 * await campaigns.run();
 * await campaigns.create({
 *   id: 'spring-sale',
 *   phoneNumberId,
 *   template: { name: 'spring_sale', language: 'en_US', body: ['20%'] },
 *   audience: { list: 'spring-sale' },
 * });
 * ```
 */
export class CampaignRunner {
  readonly #ctx: RunnerContext;
  readonly #abort = new AbortController();
  readonly #progress: ProgressReporter;
  readonly #cursors = new EnqueueCursors();
  #running = false;
  #closing: Promise<void> | undefined;

  /**
   * @throws {ValidationError} when an option is missing or out of range.
   */
  constructor(options: CampaignRunnerOptions) {
    const resolved = resolveRunnerOptions(options);
    checkParts(options);
    const { store, queue } = options;
    const hooks: HookContext = { hooks: resolved.hooks, timeoutMs: resolved.hookTimeoutMs };
    const report = (event: Parameters<typeof reportError>[1]) => reportError(hooks, event);
    this.#progress = new ProgressReporter({
      store,
      hooks,
      intervalMs: resolved.progressIntervalMs,
    });
    const runs = createRunEvents(hooks, this.#progress);
    const recipients = withProgress(
      RUNNER_PARTS.recipientEvents({ options: resolved }),
      this.#progress,
    );
    const limiter = RUNNER_PARTS.limiter({
      bucket: options.bucket,
      rateLimit: resolved.rateLimit,
      report,
    });
    const step = RUNNER_PARTS.sendStep({
      store,
      limiter,
      recipients,
      runs,
      options: resolved,
      report,
    });
    const clients = new ClientCache(options.client);
    this.#ctx = {
      store,
      queue,
      options: resolved,
      step,
      recipients,
      runs,
      progress: this.#progress,
      report,
      clientFor: (campaign) => clients.forCampaign(campaign),
      audienceFor: async (campaign) => options.audience(campaign),
      classify: RUNNER_PARTS.classify,
      signal: this.#abort.signal,
    };
  }

  /**
   * Store a campaign. Without a `startAt`, or with one in the past, the run
   * starts at once; otherwise it is `scheduled` until the tick starts it.
   *
   * Starting counts the audience and calls the `reserve` hook. An audience that
   * cannot be resolved or counted halts the run (`audience_failed`), and a
   * `reserve` that returns `false` halts it (`reservation_refused`), before any
   * send; the returned campaign shows it.
   *
   * @throws {ValidationError} when the input is invalid; nothing is stored.
   * @throws {CampaignConflictError} when the id exists.
   * @throws {MynaError} when the client options name another phone-number id; nothing is stored.
   */
  async create(input: CampaignInput): Promise<Campaign> {
    return createCampaign(this.#ctx, input);
  }

  /**
   * Start a `scheduled` campaign now: a new run attempt, the `reserve` hook,
   * then the first pass over the audience. Returns the run, `halted` when the
   * audience failed or `reserve` refused.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is not `scheduled`, or another caller started it first.
   */
  async start(campaignId: string): Promise<RunState> {
    return startCampaign(this.#ctx, campaignId);
  }

  /**
   * Pause a `running` campaign, or make a rate-limit pause a manual one. Sends
   * already past their claim finish; no new claim follows.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is not `running` or paused for a rate limit.
   */
  async pause(campaignId: string): Promise<RunState> {
    return pauseCampaign(this.#ctx, campaignId);
  }

  /**
   * Resume a `paused` or `halted` campaign with a new pass over the audience,
   * sending only to recipients not yet handled in this run attempt.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is not `paused` or `halted`.
   */
  async resume(campaignId: string): Promise<RunState> {
    return resumeCampaign(this.#ctx, campaignId);
  }

  /**
   * Cancel a campaign for good. Recipients not yet sent become `skipped`.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is `completed` or `cancelled`.
   */
  async cancel(campaignId: string): Promise<RunState> {
    return cancelCampaign(this.#ctx, campaignId);
  }

  /** The campaign with its run state and counters, or `undefined`. */
  async get(campaignId: string): Promise<Campaign | undefined> {
    return this.#ctx.store.getCampaign(campaignId);
  }

  /**
   * A page of the current run attempt's recipients, ordered by key, e.g. the
   * `unknown` ones to reconcile by hand.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   */
  async recipients(
    campaignId: string,
    options?: ListRecipientsOptions,
  ): Promise<{
    /** The records of this page. */
    readonly recipients: ReadonlyArray<RecipientRecord>;
    /** Pass as `cursor` for the next page; absent on the last page. */
    readonly cursor?: string;
  }> {
    const { store } = this.#ctx;
    if (!(await store.getCampaign(campaignId))) throw new CampaignNotFoundError(campaignId);
    return store.listRecipients(campaignId, options);
  }

  /**
   * Feed a status webhook into the campaign it belongs to. Statuses of other
   * messages are ignored, so every status can be passed:
   *
   * ```ts
   * await campaigns.applyStatus({
   *   messageId: s.id,
   *   status: s.status,
   *   timestamp: s.timestamp,
   *   callbackData: s.biz_opaque_callback_data,
   *   errors: s.errors,
   *   pricing: s.pricing,
   * });
   * ```
   *
   * @throws {ValidationError} when the update is invalid. A webhook handler
   *   should still answer 200.
   */
  async applyStatus(update: StatusUpdate): Promise<ApplyStatusResult> {
    return applyStatusUpdate(this.#ctx, update);
  }

  /**
   * Delete a finished campaign's records at once.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is `scheduled`, `running` or `paused`.
   */
  async purge(campaignId: string): Promise<void> {
    if (!isCampaignId(campaignId) || !(await this.#ctx.store.purge(campaignId))) {
      throw new CampaignNotFoundError(campaignId);
    }
  }

  /**
   * Start this process's worker and tick. Call once per process that sends.
   *
   * @throws {MynaError} when called twice, or after {@link CampaignRunner.close}.
   */
  async run(): Promise<void> {
    if (this.#closing) throw new MynaError('The campaign runner is closed', { retryable: false });
    if (this.#running) {
      throw new MynaError('The campaign runner is already running', { retryable: false });
    }
    this.#running = true;
    const { queue, options } = this.#ctx;
    await queue.process((job) => this.#handle(job), { concurrency: options.concurrency });
    await queue.every(JOB_NAMES.tick, options.tickMs);
  }

  /**
   * Stop taking jobs, let sends past their claim finish, defer the rest, and
   * close the queue, within `timeoutMs`. Call it on SIGTERM. Calling it again
   * returns the same promise.
   */
  async close(options: CloseOptions = {}): Promise<void> {
    this.#closing ??= this.#shutdown(options);
    return this.#closing;
  }

  async #shutdown(options: CloseOptions): Promise<void> {
    this.#abort.abort();
    try {
      await this.#ctx.queue.close(options);
    } finally {
      this.#progress.close();
      await this.#cursors.releaseAll();
    }
  }

  async #handle(job: CampaignJob): Promise<JobResult> {
    const ctx = this.#ctx;
    try {
      switch (job.name) {
        case JOB_NAMES.send:
          return await runSendJob(ctx, job);
        case JOB_NAMES.enqueue:
          return await runEnqueueJob(ctx, this.#cursors, job);
        case JOB_NAMES.tick:
          if (!ctx.signal.aborted) await runTick(ctx, (id) => startIfScheduled(ctx, id));
          return DONE;
        default:
          await ctx.report({
            source: 'job',
            error: new MynaError(`Job ${job.id} has an unknown name: ${job.name}`, {
              retryable: false,
            }),
          });
          return DONE;
      }
    } catch (error) {
      const { campaignId } = job.data;
      await ctx.report({
        source: 'job',
        ...(typeof campaignId === 'string' ? { campaignId } : {}),
        error,
      });
      throw error;
    }
  }
}

/** Check the parts that `resolveRunnerOptions` does not: store, queue, bucket, client and audience. */
function checkParts(options: CampaignRunnerOptions): void {
  const issues: Array<{ path: string[]; message: string }> = [];
  const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null;
  if (!isObject(options.store)) issues.push({ path: ['store'], message: 'expected a store' });
  if (!isObject(options.queue)) issues.push({ path: ['queue'], message: 'expected a queue' });
  if (!isObject(options.bucket)) issues.push({ path: ['bucket'], message: 'expected a bucket' });
  if (!isObject(options.client) && typeof options.client !== 'function') {
    issues.push({ path: ['client'], message: 'expected client options or a function' });
  }
  if (typeof options.audience !== 'function') {
    issues.push({ path: ['audience'], message: 'expected a function' });
  }
  if (issues.length > 0) throw new ValidationError('Invalid campaign runner options', issues);
}
