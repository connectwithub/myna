/**
 * The send job wrapper. It reads the campaign and its run, ends the job without
 * a send when the run is not `running` in the job's attempt, and otherwise
 * hands the job to the send step with a fresh run check and the claim.
 */
import { MynaError } from '@mynakit/cloud-api';
import { parseSendJobData, type RunCheck, type SendJobData } from '../internal/contracts.js';
import { normaliseAttempts } from '../queue/attempts.js';
import type { CampaignJob, JobResult } from '../queue/queue.js';
import type { Campaign } from '../types.js';
import { DONE, deferForClose, deferUntil, type RunnerContext } from './context.js';

const STOP: RunCheck = Object.freeze({ proceed: false, result: DONE });

/** Conditional writes a run check retries before it lets the job come back later. */
const CHECK_ROUNDS = 3;

/**
 * Decide from a fresh read of the campaign whether a send job may go on:
 *
 * - another run attempt, or no campaign: done, no write
 * - `running`: go on
 * - `paused` for a rate limit: once `resumeAt` has passed, end the pause (one
 *   caller wins) and go on; before that, defer to `resumeAt`
 * - `paused` by `pause()`, `halted`, `completed`: done, no write; the recipient
 *   stays `queued` or `retrying` for a resume
 * - `cancelled`: the recipient becomes `skipped`; done
 *
 * While the runner is closing, the job is deferred so another process takes it.
 */
export async function checkRun(
  ctx: RunnerContext,
  job: SendJobData,
  read: Campaign | undefined,
): Promise<RunCheck> {
  let campaign = read;
  for (let round = 0; round < CHECK_ROUNDS; round += 1) {
    if (ctx.signal.aborted) return { proceed: false, result: deferForClose() };
    if (!campaign || campaign.run.runAttempt !== job.runAttempt) return STOP;
    const { run } = campaign;
    if (run.status === 'running') return { proceed: true, run };
    if (run.status === 'cancelled') {
      await skipCancelled(ctx, campaign, job);
      return STOP;
    }
    if (run.status !== 'paused' || run.pauseReason !== 'rate_limit' || run.resumeAt === undefined) {
      return STOP;
    }
    if (run.resumeAt > Date.now()) return { proceed: false, result: deferUntil(run.resumeAt) };
    const resumed = await ctx.store.transitionRun(job.campaignId, {
      kind: 'end-limit-pause',
      resumeAt: run.resumeAt,
      runAttempt: run.runAttempt,
    });
    if (resumed) {
      await ctx.runs.changed(job.campaignId, 'paused', resumed);
      return { proceed: true, run: resumed };
    }
    campaign = await ctx.store.getCampaign(job.campaignId);
  }
  return { proceed: false, result: deferUntil(Date.now()) };
}

/** Run one send job. */
export async function runSendJob(ctx: RunnerContext, job: CampaignJob): Promise<JobResult> {
  const data = parseSendJobData(job.data);
  if (!data) {
    await ctx.report({
      source: 'job',
      error: new MynaError(`Job ${job.id} does not hold a send job's data`, { retryable: false }),
    });
    return DONE;
  }
  if (ctx.signal.aborted) return deferForClose();
  const campaign = await ctx.store.getCampaign(data.campaignId);
  const check = await checkRun(ctx, data, campaign);
  if (!check.proceed) return check.result;
  if (!campaign) return DONE;
  const client = await ctx.clientFor(campaign);
  return ctx.step.send({
    job: data,
    campaign: { ...campaign, run: check.run },
    client,
    attempt: normaliseAttempts(job),
    signal: ctx.signal,
    checkRun: async () => checkRun(ctx, data, await ctx.store.getCampaign(data.campaignId)),
    claim: () => ctx.store.claimRecipient(data.campaignId, data.runAttempt, data.recipientKey),
  });
}

/** Record a recipient of a cancelled run `skipped`, unless it has left `queued` and `retrying`. */
async function skipCancelled(
  ctx: RunnerContext,
  campaign: Campaign,
  job: SendJobData,
): Promise<void> {
  const change = await ctx.store.updateRecipient({
    campaignId: job.campaignId,
    runAttempt: job.runAttempt,
    key: job.recipientKey,
    state: 'skipped',
    reason: 'cancelled',
    from: ['queued', 'retrying'],
  });
  if (!change) return;
  await ctx.recipients.changed({
    campaign,
    previous: change.previous,
    record: change.record,
    source: 'run',
  });
}
