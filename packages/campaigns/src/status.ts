/**
 * The tables every store implements: the status reducer, the send-side
 * recipient transitions, the run transitions and the counters. Each is a pure
 * function here, so the stores cannot disagree.
 */
import { nextStatus } from '@mynakit/cloud-api';
import type { RecipientUpdate, RunTransition } from './store/store.js';
import type {
  CampaignCounters,
  RecipientRecord,
  RecipientState,
  RunState,
  RunStatus,
} from './types.js';

/** Every recipient state. */
export const RECIPIENT_STATES: ReadonlyArray<RecipientState> = [
  'queued',
  'sending',
  'retrying',
  'sent',
  'delivered',
  'read',
  'deleted',
  'failed',
  'unknown',
  'skipped',
];

/** Every run status. */
export const RUN_STATUSES: ReadonlyArray<RunStatus> = [
  'scheduled',
  'running',
  'paused',
  'halted',
  'completed',
  'cancelled',
];

/** States from which a recipient may still be sent: it is pending. `sending` is pending but not sendable. */
export const PENDING_STATES: ReadonlySet<RecipientState> = new Set([
  'queued',
  'sending',
  'retrying',
]);

/** States a claim may move to `sending`. */
export const SENDABLE_STATES: ReadonlySet<RecipientState> = new Set(['queued', 'retrying']);

/** The statuses a campaign recipient takes from webhooks. `played` and unknown values are ignored. */
const CAMPAIGN_STATUSES: ReadonlySet<string> = new Set([
  'sent',
  'delivered',
  'read',
  'failed',
  'deleted',
]);

/** States in which a recipient takes statuses: claimed, possibly accepted, or accepted. */
const TAKES_STATUSES: ReadonlySet<RecipientState> = new Set([
  'sending',
  'unknown',
  'sent',
  'delivered',
  'read',
]);

/**
 * Fold a status webhook into a recipient's state, forward only:
 *
 * | current \ incoming | `sent` | `delivered` | `read` | `failed` | `deleted` |
 * |---|---|---|---|---|---|
 * | `sending`, `unknown` | `sent` | `delivered` | `read` | `failed` | `deleted` |
 * | `sent` | – | `delivered` | `read` | `failed` | `deleted` |
 * | `delivered` | – | – | `read` | – | `deleted` |
 * | `read` | – | – | – | – | `deleted` |
 * | `queued`, `retrying`, `failed`, `deleted`, `skipped` | – | – | – | – | – |
 *
 * "–" returns `current` unchanged. Any other status (`played`, or one Meta adds
 * later) also leaves it unchanged. Statuses are ordered by rank, never by
 * timestamp, using cloud-api's `nextStatus`; a message that was delivered no
 * longer takes `failed`.
 *
 * @param current The recipient's state.
 * @param incoming The `status` of the webhook, as Meta sent it.
 */
export function reduceStatus(current: RecipientState, incoming: string): RecipientState {
  if (!CAMPAIGN_STATUSES.has(incoming) || !TAKES_STATUSES.has(current)) return current;
  if (incoming === 'failed' && (current === 'delivered' || current === 'read')) return current;
  const delivery = current === 'sending' || current === 'unknown' ? undefined : current;
  const next = nextStatus(delivery as 'sent' | 'delivered' | 'read' | undefined, incoming);
  return (next as RecipientState | undefined) ?? current;
}

/** Send-side changes other than `sent`: the states each target may be reached from (`null`: no record). */
export const SEND_TRANSITIONS: Readonly<
  Record<Exclude<RecipientUpdate['state'], 'sent'>, ReadonlyArray<RecipientState | null>>
> = {
  retrying: ['sending'],
  failed: ['sending'],
  unknown: ['sending'],
  skipped: [null, 'queued', 'retrying'],
};

/**
 * Whether a send-side change is allowed from a state. `sent` is allowed from
 * any record, because it goes through {@link reduceStatus}; it needs a record.
 */
export function canUpdateRecipient(
  from: RecipientState | null,
  to: RecipientUpdate['state'],
): boolean {
  if (to === 'sent') return from !== null;
  return SEND_TRANSITIONS[to].includes(from);
}

/** Counters with every field 0. */
export const ZERO_COUNTERS: CampaignCounters = Object.freeze({
  queued: 0,
  sent: 0,
  delivered: 0,
  read: 0,
  failed: 0,
  unknown: 0,
  skipped: 0,
});

/** The counters each state counts in; `read` also counts a `deleted` record that was read. */
export const COUNTED_IN: Readonly<Record<RecipientState, ReadonlyArray<keyof CampaignCounters>>> = {
  queued: ['queued'],
  sending: ['queued'],
  retrying: ['queued'],
  sent: ['queued', 'sent'],
  delivered: ['queued', 'sent', 'delivered'],
  read: ['queued', 'sent', 'delivered', 'read'],
  deleted: ['queued', 'sent', 'delivered'],
  failed: ['queued', 'failed'],
  unknown: ['queued', 'unknown'],
  skipped: ['queued', 'skipped'],
};

/** What one record adds to the counters; `null` (no record) adds nothing. */
export function countsOf(
  record: Pick<RecipientRecord, 'state' | 'readAt'> | null,
): CampaignCounters {
  if (record === null) return ZERO_COUNTERS;
  const counts: Record<keyof CampaignCounters, number> = { ...ZERO_COUNTERS };
  for (const counter of COUNTED_IN[record.state]) counts[counter] = 1;
  if (record.readAt !== undefined) counts.read = 1;
  return counts;
}

/** The counter changes of one record change: `countsOf(after) − countsOf(before)`. */
export function counterDeltas(
  before: Pick<RecipientRecord, 'state' | 'readAt'> | null,
  after: Pick<RecipientRecord, 'state' | 'readAt'> | null,
): CampaignCounters {
  const a = countsOf(before);
  const b = countsOf(after);
  return {
    queued: b.queued - a.queued,
    sent: b.sent - a.sent,
    delivered: b.delivered - a.delivered,
    read: b.read - a.read,
    failed: b.failed - a.failed,
    unknown: b.unknown - a.unknown,
    skipped: b.skipped - a.skipped,
  };
}

/** Counters plus deltas. */
export function addCounters(
  counters: CampaignCounters,
  deltas: CampaignCounters,
): CampaignCounters {
  return {
    queued: counters.queued + deltas.queued,
    sent: counters.sent + deltas.sent,
    delivered: counters.delivered + deltas.delivered,
    read: counters.read + deltas.read,
    failed: counters.failed + deltas.failed,
    unknown: counters.unknown + deltas.unknown,
    skipped: counters.skipped + deltas.skipped,
  };
}

/**
 * The run's `failureStreak` after a send-side recipient change that took effect:
 * one more for a `failed` that counts toward the breaker, 0 for `sent`,
 * unchanged for anything else.
 */
export function nextFailureStreak(
  streak: number,
  change: Pick<RecipientUpdate, 'state' | 'countsTowardBreaker'>,
): number {
  if (change.state === 'failed') return change.countsTowardBreaker === true ? streak + 1 : streak;
  if (change.state === 'sent') return 0;
  return streak;
}

/**
 * The run's `limitPauses` after a send-side recipient change that took effect:
 * 0 for `sent`, since an accepted send ends a run of rate-limit pauses;
 * unchanged for anything else.
 */
export function nextLimitPauses(
  limitPauses: number,
  change: Pick<RecipientUpdate, 'state'>,
): number {
  return change.state === 'sent' ? 0 : limitPauses;
}

/** Recipients still pending: `queued − (sent + failed + unknown + skipped)`. */
export function pendingOf(counters: CampaignCounters): number {
  return counters.queued - counters.sent - counters.failed - counters.unknown - counters.skipped;
}

/** What the `complete` transition needs besides the run: whether the pass is finished, and the counters. */
export interface RunProgress {
  /** Whether {@link CampaignStore.finishPass} ran for the run's current pass. */
  readonly passFinished: boolean;
  /** The counters of the run attempt. */
  readonly counters: CampaignCounters;
}

/** The run fields that describe a pause or a halt, cleared when the run leaves it. */
type TransientField = 'pauseReason' | 'resumeAt' | 'haltReason';

function without(run: RunState, fields: ReadonlyArray<TransientField | 'total'>): RunState {
  const copy: Record<string, unknown> = { ...run };
  for (const field of fields) delete copy[field];
  return copy as unknown as RunState;
}

const ALL_TRANSIENT: ReadonlyArray<TransientField> = ['pauseReason', 'resumeAt', 'haltReason'];

/**
 * Apply a run transition to a run state, or return `null` when it does not
 * apply. The table is in {@link RunTransition}; `now` stamps the times.
 */
export function applyRunTransition(
  run: RunState,
  transition: RunTransition,
  now: number,
  progress: RunProgress,
): RunState | null {
  if (
    transition.kind !== 'start' &&
    'runAttempt' in transition &&
    transition.runAttempt !== undefined &&
    transition.runAttempt !== run.runAttempt
  ) {
    return null;
  }
  const { status } = run;
  switch (transition.kind) {
    case 'start':
      if (status !== 'scheduled') return null;
      return {
        ...without(run, [...ALL_TRANSIENT, 'total']),
        status: 'running',
        runAttempt: run.runAttempt + 1,
        pass: 1,
        limitPauses: 0,
        failureStreak: 0,
        startedAt: now,
        updatedAt: now,
      };
    case 'pause':
      if (status !== 'running' && !(status === 'paused' && run.pauseReason === 'rate_limit')) {
        return null;
      }
      return {
        ...without(run, ALL_TRANSIENT),
        status: 'paused',
        pauseReason: 'manual',
        pausedAt: now,
        updatedAt: now,
      };
    case 'pause-for-limit':
      if (status !== 'running') return null;
      return {
        ...without(run, ALL_TRANSIENT),
        status: 'paused',
        pauseReason: 'rate_limit',
        resumeAt: transition.resumeAt,
        limitPauses: run.limitPauses + 1,
        pausedAt: now,
        updatedAt: now,
      };
    case 'end-limit-pause':
      if (status !== 'paused' || run.pauseReason !== 'rate_limit') return null;
      if (run.resumeAt !== transition.resumeAt) return null;
      return { ...without(run, ALL_TRANSIENT), status: 'running', updatedAt: now };
    case 'resume':
      if (status !== 'paused' && status !== 'halted') return null;
      return {
        ...without(run, [...ALL_TRANSIENT, 'total']),
        status: 'running',
        pass: run.pass + 1,
        limitPauses: 0,
        updatedAt: now,
      };
    case 'halt':
      if (status !== 'running' && !(status === 'paused' && run.pauseReason === 'rate_limit')) {
        return null;
      }
      return {
        ...without(run, ALL_TRANSIENT),
        status: 'halted',
        haltReason: transition.reason,
        haltedAt: now,
        updatedAt: now,
      };
    case 'cancel':
      if (status === 'completed' || status === 'cancelled') return null;
      return {
        ...without(run, ALL_TRANSIENT),
        status: 'cancelled',
        cancelledAt: now,
        updatedAt: now,
      };
    case 'complete':
      if (status !== 'running' || !progress.passFinished) return null;
      if (pendingOf(progress.counters) !== 0) return null;
      return { ...run, status: 'completed', completedAt: now, updatedAt: now };
    case 'set-total':
      if (status !== 'running' && status !== 'paused' && status !== 'halted') return null;
      if (transition.runAttempt !== run.runAttempt || transition.pass !== run.pass) return null;
      return { ...run, total: transition.total, updatedAt: now };
  }
}
