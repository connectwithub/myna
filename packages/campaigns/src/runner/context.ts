/**
 * What the runner's jobs and calls share: the store, the queue, the resolved
 * options, the hooks behind their contracts, and a few small helpers.
 */
import type { CloudApiClient } from '@mynakit/cloud-api';
import type {
  RecipientEvents,
  ResolvedRunnerOptions,
  RunEvents,
  SendStep,
} from '../internal/contracts.js';
import type { CampaignQueue, JobResult } from '../queue/queue.js';
import type { CampaignStore } from '../store/store.js';
import type {
  Audience,
  Campaign,
  CampaignErrorEvent,
  HaltReason,
  RunState,
  RunStatus,
} from '../types.js';
import type { RunnerParts } from './parts.js';

/** Everything a runner's job handlers and calls work with. */
export interface RunnerContext {
  /** The store. */
  readonly store: CampaignStore;
  /** The queue. */
  readonly queue: CampaignQueue;
  /** The runner's options, defaults applied. */
  readonly options: ResolvedRunnerOptions;
  /** The step that sends to one recipient. */
  readonly step: SendStep;
  /** Recipient hooks; every change also feeds progress. */
  readonly recipients: RecipientEvents;
  /** Run hooks: `onRunStateChange` and a progress call. */
  readonly runs: RunEvents;
  /** Progress calls, throttled per campaign. */
  readonly progress: {
    /** A recipient of the campaign changed: report progress if the interval allows. */
    touch(campaignId: string): Promise<void>;
  };
  /** Report a problem to `onError`. Never throws. */
  readonly report: (event: CampaignErrorEvent) => Promise<void>;
  /** The client for a campaign's phone number. */
  readonly clientFor: (
    campaign: Pick<Campaign, 'id' | 'phoneNumberId' | 'tenantId'>,
  ) => Promise<CloudApiClient>;
  /** The audience of a campaign. */
  readonly audienceFor: (campaign: Campaign) => Promise<Audience>;
  /** The classifier for `failed` statuses, when the runner has one. */
  readonly classify: RunnerParts['classify'];
  /** Aborted once the runner is closing. */
  readonly signal: AbortSignal;
}

/** The result that ends a job. */
export const DONE: JobResult = Object.freeze({ kind: 'done' });

/** How far a job is pushed back when the runner is closing, so another process can take it. */
export const CLOSING_DEFER_MS = 1000;

/** The most a deferred job is spread past the time it waits for, so jobs do not all wake at once. */
export const DEFER_JITTER_MS = 250;

/** A `defer` result for `untilMs`, spread by up to {@link DEFER_JITTER_MS}. */
export function deferUntil(untilMs: number): JobResult {
  return { kind: 'defer', untilMs: untilMs + Math.floor(Math.random() * DEFER_JITTER_MS) };
}

/** The `defer` result of a job that arrives while the runner is closing. */
export function deferForClose(): JobResult {
  return { kind: 'defer', untilMs: Date.now() + CLOSING_DEFER_MS };
}

/** The message of an unknown thrown value. */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return 'unknown error';
  }
}

/**
 * Halt a run in `runAttempt` and report the change. Returns the halted run, or
 * `null` when the run was no longer `running` (or paused for a rate limit) in
 * that attempt.
 */
export async function haltRun(
  ctx: Pick<RunnerContext, 'store' | 'runs'>,
  campaignId: string,
  from: RunStatus,
  runAttempt: number,
  reason: HaltReason,
): Promise<RunState | null> {
  const halted = await ctx.store.transitionRun(campaignId, { kind: 'halt', reason, runAttempt });
  if (halted) await ctx.runs.changed(campaignId, from, halted);
  return halted;
}
