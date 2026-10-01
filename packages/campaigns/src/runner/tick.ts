/**
 * The tick: a recurring job that runs once per `tickMs` across every process
 * sharing the queue. It starts due scheduled campaigns, ends rate-limit pauses
 * whose `resumeAt` has passed (a backstop to the first send job that sees it),
 * records claims older than `staleClaimMs` as `unknown`, re-adds the enqueuer
 * of a run whose start was cut short, and completes runs with nothing pending.
 * A failure for one campaign is reported to `onError`; the others go on.
 */
import { STORE_DEFAULTS } from '../store/store.js';
import type { Campaign } from '../types.js';
import type { RunnerContext } from './context.js';
import { enqueueJob } from './enqueue.js';

/** Start a campaign the tick or `create` found due. */
export type StartDue = (campaignId: string) => Promise<unknown>;

/** Run one tick. Never throws. */
export async function runTick(ctx: RunnerContext, startDue: StartDue): Promise<void> {
  const now = Date.now();
  let due: ReadonlyArray<string> = [];
  try {
    due = await ctx.store.dueScheduled(now);
  } catch (error) {
    await ctx.report({ source: 'tick', error });
  }
  for (const campaignId of due) {
    try {
      await startDue(campaignId);
    } catch (error) {
      await ctx.report({ source: 'tick', campaignId, error });
    }
  }

  let active: ReadonlyArray<string> = [];
  try {
    active = await ctx.store.activeCampaigns();
  } catch (error) {
    await ctx.report({ source: 'tick', error });
  }
  for (const campaignId of active) {
    try {
      await tickCampaign(ctx, campaignId, now);
    } catch (error) {
      await ctx.report({ source: 'tick', campaignId, error });
    }
  }
}

async function tickCampaign(ctx: RunnerContext, campaignId: string, now: number): Promise<void> {
  const campaign = await ctx.store.getCampaign(campaignId);
  if (!campaign) return;
  let { run } = campaign;

  if (
    run.status === 'paused' &&
    run.pauseReason === 'rate_limit' &&
    run.resumeAt !== undefined &&
    run.resumeAt <= now
  ) {
    const resumed = await ctx.store.transitionRun(campaignId, {
      kind: 'end-limit-pause',
      resumeAt: run.resumeAt,
      runAttempt: run.runAttempt,
    });
    if (resumed) {
      await ctx.runs.changed(campaignId, 'paused', resumed);
      run = resumed;
    }
  }

  if (await sweepStaleClaims(ctx, campaign, now)) return;

  if (run.status !== 'running') return;
  if (run.total === undefined && now - run.updatedAt >= enqueuerGraceMs(ctx)) {
    await ctx.queue.add([
      enqueueJob(
        { campaignId, runAttempt: run.runAttempt, pass: run.pass },
        ctx.options.maxAttempts,
      ),
    ]);
  }
  const completed = await ctx.store.transitionRun(campaignId, {
    kind: 'complete',
    runAttempt: run.runAttempt,
  });
  if (completed) await ctx.runs.changed(campaignId, 'running', completed);
}

/**
 * Record `unknown` every recipient claimed longer ago than `staleClaimMs`: its
 * job is gone, and Meta may or may not have accepted its message. Returns true
 * when one of those changes completed the run.
 */
async function sweepStaleClaims(
  ctx: RunnerContext,
  campaign: Campaign,
  now: number,
): Promise<boolean> {
  const stale = await ctx.store.staleClaims(
    campaign.id,
    now - ctx.options.staleClaimMs,
    STORE_DEFAULTS.staleLimit,
  );
  let completed = false;
  for (const record of stale) {
    const change = await ctx.store.updateRecipient({
      campaignId: campaign.id,
      runAttempt: record.runAttempt,
      key: record.key,
      state: 'unknown',
      reason: 'stale_claim',
      from: ['sending'],
      claimedAt: record.claimedAt,
    });
    if (!change) continue;
    await ctx.recipients.changed({
      campaign,
      previous: change.previous,
      record: change.record,
      source: 'run',
    });
    if (change.completed) {
      completed = true;
      await ctx.runs.changed(campaign.id, 'running', change.completed);
    }
  }
  return completed;
}

/**
 * How long a running pass may go without its audience count before the tick
 * adds its enqueuer again: long enough for a start to finish its `reserve`
 * call and add the enqueuer itself.
 */
function enqueuerGraceMs(ctx: RunnerContext): number {
  return ctx.options.hookTimeoutMs + ctx.options.tickMs;
}
