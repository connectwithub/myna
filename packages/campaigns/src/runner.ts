import { notImplemented } from './internal/not-implemented.js';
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
 */
export class CampaignRunner {
  /**
   * @throws {ValidationError} when an option is out of range.
   */
  constructor(options: CampaignRunnerOptions) {
    void options;
  }

  /**
   * Store a campaign. Without a `startAt`, or with one in the past, the run
   * starts at once; otherwise it is `scheduled` until the tick starts it.
   *
   * @throws {ValidationError} when the input is invalid; nothing is stored.
   * @throws {CampaignConflictError} when the id exists.
   * @throws {MynaError} when the client options name another phone-number id.
   */
  async create(input: CampaignInput): Promise<Campaign> {
    void input;
    return notImplemented('CampaignRunner.create');
  }

  /**
   * Start a `scheduled` campaign now.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is not `scheduled`, or another caller started it first.
   */
  async start(campaignId: string): Promise<RunState> {
    void campaignId;
    return notImplemented('CampaignRunner.start');
  }

  /**
   * Pause a `running` campaign. Sends already past their claim finish; no new
   * claim follows.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is not `running`.
   */
  async pause(campaignId: string): Promise<RunState> {
    void campaignId;
    return notImplemented('CampaignRunner.pause');
  }

  /**
   * Resume a `paused` or `halted` campaign with a new pass over the audience,
   * sending only to recipients not yet handled in this run attempt.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is not `paused` or `halted`.
   */
  async resume(campaignId: string): Promise<RunState> {
    void campaignId;
    return notImplemented('CampaignRunner.resume');
  }

  /**
   * Cancel a campaign for good. Recipients not yet sent become `skipped`.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is `completed` or `cancelled`.
   */
  async cancel(campaignId: string): Promise<RunState> {
    void campaignId;
    return notImplemented('CampaignRunner.cancel');
  }

  /** The campaign with its run state and counters, or `undefined`. */
  async get(campaignId: string): Promise<Campaign | undefined> {
    void campaignId;
    return notImplemented('CampaignRunner.get');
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
    void campaignId;
    void options;
    return notImplemented('CampaignRunner.recipients');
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
    void update;
    return notImplemented('CampaignRunner.applyStatus');
  }

  /**
   * Delete a finished campaign's records at once.
   *
   * @throws {CampaignNotFoundError} when there is no such campaign.
   * @throws {CampaignConflictError} when it is `scheduled`, `running` or `paused`.
   */
  async purge(campaignId: string): Promise<void> {
    void campaignId;
    return notImplemented('CampaignRunner.purge');
  }

  /** Start this process's worker and tick. Call once per process that sends. */
  async run(): Promise<void> {
    return notImplemented('CampaignRunner.run');
  }

  /**
   * Stop taking jobs, let sends past their claim finish, defer the rest, and
   * close the queue, within `timeoutMs`. Call it on SIGTERM.
   */
  async close(options?: CloseOptions): Promise<void> {
    void options;
  }
}
