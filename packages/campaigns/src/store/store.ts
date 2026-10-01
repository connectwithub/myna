import type {
  ApplyStatusResult,
  Campaign,
  CampaignCounters,
  HaltReason,
  ListRecipientsOptions,
  ListRecipientsResult,
  RecipientRecord,
  RecipientState,
  RunState,
  StatusUpdate,
} from '../types.js';

/**
 * A conditional change to a campaign's run, for {@link CampaignStore.transitionRun}.
 * Each kind applies only from the statuses listed; any other status refuses it.
 *
 * | Kind | From | To |
 * |---|---|---|
 * | `start` | `scheduled` | `running`: `runAttempt` + 1, `pass` 1, `limitPauses` and `failureStreak` 0 |
 * | `pause` | `running`, `paused` (`rate_limit`) | `paused` (`manual`) |
 * | `pause-for-limit` | `running` | `paused` (`rate_limit`, `resumeAt`): `limitPauses` + 1 |
 * | `end-limit-pause` | `paused` (`rate_limit`) with this `resumeAt` | `running`; `limitPauses` unchanged |
 * | `resume` | `paused`, `halted` | `running`: `pass` + 1, `limitPauses` 0 |
 * | `halt` | `running`, `paused` (`rate_limit`) | `halted` |
 * | `cancel` | `scheduled`, `running`, `paused`, `halted` | `cancelled` |
 * | `complete` | `running`, once the pass is finished and nothing is pending | `completed` |
 * | `set-total` | `running`, `paused`, `halted`, in this attempt and pass | unchanged; records `total` |
 *
 * A kind with `runAttempt` applies only to that run attempt, so a job of an
 * older attempt cannot change a newer run. A `pause` during a rate-limit pause
 * makes it a manual one: its `resumeAt` is cleared, so `end-limit-pause` no
 * longer matches and only `resume()` starts the run again.
 */
export type RunTransition =
  | {
      /** Start the run. */
      readonly kind: 'start';
    }
  | {
      /** Pause the run on request, or turn a rate-limit pause into a manual one. */
      readonly kind: 'pause';
    }
  | {
      /** Pause the run because Meta answered 130429 for the number. */
      readonly kind: 'pause-for-limit';
      /** When the pause ends, in epoch ms. */
      readonly resumeAt: number;
      /** Apply only to this run attempt. */
      readonly runAttempt?: number;
    }
  | {
      /** End a rate-limit pause whose `resumeAt` has passed. One caller wins. */
      readonly kind: 'end-limit-pause';
      /** The `resumeAt` the caller read; a pause set since then is left alone. */
      readonly resumeAt: number;
      /** Apply only to this run attempt. */
      readonly runAttempt?: number;
    }
  | {
      /** Resume a paused or halted run with a new pass. */
      readonly kind: 'resume';
    }
  | {
      /** Halt the run. */
      readonly kind: 'halt';
      /** Why. */
      readonly reason: HaltReason;
      /** Apply only to this run attempt. */
      readonly runAttempt?: number;
    }
  | {
      /** Cancel the campaign for good. */
      readonly kind: 'cancel';
    }
  | {
      /** Complete the run, if its pass is finished and no recipient is pending. */
      readonly kind: 'complete';
      /** Apply only to this run attempt. */
      readonly runAttempt?: number;
    }
  | {
      /** Record the audience count of a pass. The status does not change. */
      readonly kind: 'set-total';
      /** The run attempt the count belongs to. */
      readonly runAttempt: number;
      /** The pass the count belongs to. */
      readonly pass: number;
      /** The audience's `count()`. */
      readonly total: number;
    };

/**
 * A send-side change to one recipient, for {@link CampaignStore.updateRecipient}.
 *
 * `sent` goes through `reduceStatus`, so a status that arrived first is never
 * moved back; it also records the message id and applies statuses parked under
 * it. Every other state must be allowed from the current one:
 *
 * | To | From |
 * |---|---|
 * | `retrying` | `sending` |
 * | `failed` | `sending` |
 * | `unknown` | `sending` |
 * | `skipped` | no record, `queued`, `retrying` |
 *
 * In the same step, the run's `failureStreak` and `limitPauses` change when
 * the update is for the run's current attempt:
 *
 * | Update | `failureStreak` | `limitPauses` |
 * |---|---|---|
 * | `failed` with `countsTowardBreaker: true` | + 1 | unchanged |
 * | `failed` without it | unchanged | unchanged |
 * | `sent` | 0 | 0 |
 * | `retrying`, `unknown`, `skipped` | unchanged | unchanged |
 *
 * So both count failures in a row: a send Meta accepted ends the streak of
 * breaker failures and the streak of rate-limit pauses.
 */
export interface RecipientUpdate {
  /** The campaign id. */
  readonly campaignId: string;
  /** The run attempt. */
  readonly runAttempt: number;
  /** The recipient key. */
  readonly key: string;
  /** The state to move to. */
  readonly state: 'sent' | 'retrying' | 'failed' | 'unknown' | 'skipped';
  /** Apply only when the current state is one of these (`null`: no record). The table above still applies. */
  readonly from?: ReadonlyArray<RecipientState | null> | undefined;
  /** Apply only when the record's `claimedAt` is this, so a sweep never undoes a newer claim. */
  readonly claimedAt?: number | undefined;
  /** Why, for `skipped`, `failed` and `unknown`. */
  readonly reason?: RecipientRecord['reason'] | undefined;
  /** Meta's error, for `retrying` and `failed`. */
  readonly error?: RecipientRecord['error'] | undefined;
  /** Meta's message id, with `sent`. */
  readonly messageId?: string | undefined;
  /** Meta's acceptance state from the send's answer, with `sent`. */
  readonly messageStatus?: string | undefined;
  /** The pass to stamp on a record this update creates (`skipped` with no record). Default: the run's pass. */
  readonly pass?: number | undefined;
  /**
   * With `failed`: the failure counts toward the repeated-failure breaker (a
   * template or permanent error, or invalid values), so the run's
   * `failureStreak` goes up by one. Recipient-category failures leave it
   * unchanged. Default false.
   */
  readonly countsTowardBreaker?: boolean | undefined;
}

/** The answer to {@link CampaignStore.enqueueRecipients}. */
export interface EnqueueRecipientsResult {
  /** The keys to add a send job for: the new ones and the `queued` or `retrying` ones. */
  readonly keys: ReadonlyArray<string>;
  /** How many of them are new to the run attempt. */
  readonly created: number;
}

/** The answer to {@link CampaignStore.finishPass}. */
export interface FinishPassResult {
  /**
   * The recipients this call moved to `skipped` (`not_in_audience`): each
   * record after the change, with the state it had before (`queued` or
   * `retrying`), so the caller can report the changes.
   */
  readonly skipped: ReadonlyArray<{
    /** The state before the change. */
    readonly previous: RecipientState;
    /** The record after the change. */
    readonly record: RecipientRecord;
  }>;
  /** The run, when this call completed it. */
  readonly completed?: RunState;
}

/** The answer to {@link CampaignStore.updateRecipient}, when the change applied. */
export interface UpdateRecipientResult {
  /** The record after the change. */
  readonly record: RecipientRecord;
  /** The state before the change, `null` when there was no record. */
  readonly previous: RecipientState | null;
  /** The run's `failureStreak` after the change. */
  readonly failureStreak: number;
  /** The run, when this change completed it. */
  readonly completed?: RunState;
}

/**
 * The answer to {@link CampaignStore.applyStatus}: the runner's
 * {@link ApplyStatusResult}, plus what the runner needs to report the change.
 */
export interface StoreApplyStatusResult extends ApplyStatusResult {
  /** The recipient's state before the status, when found. */
  readonly previous?: RecipientState;
  /** The record after the status, when found. */
  readonly record?: RecipientRecord;
  /** The run, when this status completed it. */
  readonly completed?: RunState;
}

/**
 * The answer to {@link CampaignStore.claimRecipient}.
 *
 * - `claimed`: the recipient moved from `queued` or `retrying` to `sending`;
 *   the caller may send
 * - `in-flight`: it is already `sending`; never send
 * - `done`: it is in a final state; nothing to do
 * - `missing`: no record in this run attempt
 */
export type ClaimResult =
  | {
      /** The caller holds the claim and may send. */
      readonly outcome: 'claimed';
      /** The record after the claim. */
      readonly record: RecipientRecord;
    }
  | {
      /** Already `sending`. */
      readonly outcome: 'in-flight';
      /** The record as found. */
      readonly record: RecipientRecord;
    }
  | {
      /** In a final state. */
      readonly outcome: 'done';
      /** The record as found. */
      readonly record: RecipientRecord;
    }
  | {
      /** No record in this run attempt. */
      readonly outcome: 'missing';
    };

/**
 * Where campaigns, their runs and their recipients are kept. Every method is
 * one atomic step: a run transition, a recipient change with its counter deltas
 * and the completion check, a claim, an enqueue batch. Two processes calling
 * the same method on the same record never both win.
 *
 * A recipient change completes the run in the same step when the run is
 * `running`, its current pass is finished ({@link CampaignStore.finishPass}),
 * and `sent + failed + unknown + skipped = queued`. The change then reports the
 * completed run, so the process that made it can report the run change.
 *
 * The run's `limitPauses` and `failureStreak` live in the store too, changed in
 * the same step as the transition or recipient change that moves them (see
 * {@link RunTransition} and {@link RecipientUpdate}), so every process checks
 * its limits against the same numbers.
 *
 * Records are kept per run attempt. Completed and cancelled campaigns expire
 * after the store's retention.
 */
export interface CampaignStore {
  /**
   * Store a new campaign with a `scheduled` run (`runAttempt` 0, `pass` 0) and
   * zero counters.
   *
   * @throws {CampaignConflictError} when the id exists.
   */
  createCampaign(input: Omit<Campaign, 'run' | 'counters'>): Promise<Campaign>;

  /** The campaign, its run and the counters of the current run attempt, or `undefined`. */
  getCampaign(campaignId: string): Promise<Campaign | undefined>;

  /**
   * Apply a run transition (see {@link RunTransition}) if the run is in a
   * status it applies from. Returns the run state after it, or `null` when the
   * campaign does not exist or the transition does not apply, including when
   * another caller won a race to it.
   */
  transitionRun(campaignId: string, transition: RunTransition): Promise<RunState | null>;

  /** Ids of `scheduled` campaigns whose `startAt` is at or before `at`, earliest first. */
  dueScheduled(at: number, limit?: number): Promise<ReadonlyArray<string>>;

  /** Ids of campaigns that have started and not finished: `running`, `paused` or `halted`. */
  activeCampaigns(): Promise<ReadonlyArray<string>>;

  /**
   * One batch of a pass. For each key: create a `queued` record when there is
   * none, or stamp the pass on a `queued` or `retrying` record. Keys in any
   * other state are left alone. Duplicate keys count once.
   *
   * Returns `null`, writing nothing, unless the run is `running` or `paused` in
   * this run attempt and pass.
   */
  enqueueRecipients(
    campaignId: string,
    runAttempt: number,
    pass: number,
    keys: ReadonlyArray<string>,
  ): Promise<EnqueueRecipientsResult | null>;

  /**
   * End a pass: every `queued` or `retrying` record that this pass did not
   * stamp becomes `skipped` (`not_in_audience`), the pass is marked finished,
   * and the run completes if nothing is pending. The answer lists the records
   * it skipped, with their state before, ordered by key.
   *
   * Returns `null`, writing nothing, unless the run is `running`, `paused` or
   * `halted` in this run attempt and pass.
   */
  finishPass(
    campaignId: string,
    runAttempt: number,
    pass: number,
  ): Promise<FinishPassResult | null>;

  /** Move a recipient from `queued` or `retrying` to `sending`, stamping `claimedAt`. See {@link ClaimResult}. */
  claimRecipient(campaignId: string, runAttempt: number, key: string): Promise<ClaimResult>;

  /**
   * Apply a send-side change (see {@link RecipientUpdate}) with its counter
   * deltas and the completion check. Returns `null`, writing nothing, when the
   * change is not allowed from the current state or a guard does not match.
   */
  updateRecipient(update: RecipientUpdate): Promise<UpdateRecipientResult | null>;

  /**
   * Apply a status webhook. The recipient is found by the callback data, or
   * else by the message id; a status for a message id no recipient holds yet
   * is parked until a send records that id, or until it expires. The state goes
   * through `reduceStatus`; `pricing`, the first `read` time and a `failed`
   * status's error are recorded. Statuses whose callback data is not Myna's, or
   * that name a campaign or run attempt the store does not hold, are ignored
   * without a write.
   */
  applyStatus(update: StatusUpdate): Promise<StoreApplyStatusResult>;

  /** The counters of the campaign's current run attempt, or `undefined` for an unknown campaign. */
  getCounters(campaignId: string): Promise<CampaignCounters | undefined>;

  /** A page of the current run attempt's records, ordered by key. */
  listRecipients(
    campaignId: string,
    options?: ListRecipientsOptions,
  ): Promise<ListRecipientsResult>;

  /** Recipients of the current run attempt that have been `sending` since before `claimedBefore`. */
  staleClaims(
    campaignId: string,
    claimedBefore: number,
    limit?: number,
  ): Promise<ReadonlyArray<RecipientRecord>>;

  /**
   * Delete every record of the campaign at once. Returns false when there was
   * no such campaign.
   *
   * @throws {CampaignConflictError} when the campaign is `scheduled`, `running`
   *   or `paused`.
   */
  purge(campaignId: string): Promise<boolean>;
}

/** Defaults shared by the stores. */
export const STORE_DEFAULTS = {
  /** Completed and cancelled campaigns are kept 30 days. */
  retentionMs: 30 * 24 * 60 * 60 * 1000,
  /** A status for an unknown message id waits 10 minutes for its send. */
  parkedStatusTtlMs: 10 * 60 * 1000,
  /** Records per page of {@link CampaignStore.listRecipients}. */
  pageSize: 100,
  /** The largest page of {@link CampaignStore.listRecipients}. */
  maxPageSize: 1000,
  /** Ids per call of {@link CampaignStore.dueScheduled}. */
  dueLimit: 100,
  /** Records per call of {@link CampaignStore.staleClaims}. */
  staleLimit: 100,
} as const;
