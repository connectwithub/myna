/**
 * The runner's calls on one campaign: create, start, pause, resume, cancel and
 * status updates. Each run change is one conditional store write; the caller
 * that made it reports it. A call the run's status does not allow throws
 * `CampaignConflictError`, with the status found.
 */
import { classifyMetaError, ValidationError } from '@mynakit/cloud-api';
import type { z } from 'zod';
import { CampaignConflictError, CampaignNotFoundError } from '../errors.js';
import { CampaignInputSchema, StatusUpdateSchema } from '../schemas.js';
import type {
  ApplyStatusResult,
  Campaign,
  CampaignInput,
  RecipientRecord,
  RunState,
  RunStatus,
  StatusUpdate,
} from '../types.js';
import { haltRun, messageOf, type RunnerContext } from './context.js';
import { countAudience, enqueueJob } from './enqueue.js';

/** Check a value against a schema, or throw cloud-api's `ValidationError` with every issue. */
function parse<S extends z.ZodType>(schema: S, value: unknown, message: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError(
      message,
      result.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    );
  }
  return result.data;
}

/** The error for a refused run change: not found, or a conflict with the status found now. */
async function refused(
  ctx: RunnerContext,
  campaignId: string,
  operation: CampaignConflictError['operation'],
): Promise<Error> {
  const campaign = await ctx.store.getCampaign(campaignId);
  return campaign
    ? new CampaignConflictError(campaignId, campaign.run.status, operation)
    : new CampaignNotFoundError(campaignId);
}

async function read(ctx: RunnerContext, campaignId: string): Promise<Campaign> {
  const campaign = await ctx.store.getCampaign(campaignId);
  if (!campaign) throw new CampaignNotFoundError(campaignId);
  return campaign;
}

/**
 * Validate and store a campaign, after checking its client options. Without a
 * `startAt`, or with one that has passed, its run starts at once.
 */
export async function createCampaign(ctx: RunnerContext, input: CampaignInput): Promise<Campaign> {
  const parsed = parse(CampaignInputSchema, input, 'Invalid campaign');
  await ctx.clientFor(parsed);
  const created = await ctx.store.createCampaign(parsed);
  if (parsed.startAt === undefined || parsed.startAt <= Date.now()) {
    await startIfScheduled(ctx, parsed.id);
  }
  return (await ctx.store.getCampaign(parsed.id)) ?? created;
}

/** Start a `scheduled` campaign, or throw when another caller started it first. */
export async function startCampaign(ctx: RunnerContext, campaignId: string): Promise<RunState> {
  const run = await ctx.store.transitionRun(campaignId, { kind: 'start' });
  if (!run) throw await refused(ctx, campaignId, 'start');
  return launch(ctx, campaignId, run);
}

/** Start a campaign if it is still `scheduled`; nothing happens when another caller won. */
export async function startIfScheduled(ctx: RunnerContext, campaignId: string): Promise<void> {
  const run = await ctx.store.transitionRun(campaignId, { kind: 'start' });
  if (run) await launch(ctx, campaignId, run);
}

/**
 * The rest of a start, once the claim is won: report it, count the audience,
 * ask `reserve`, and add the enqueuer of pass 1. An audience that cannot be
 * resolved or counted halts the run (`audience_failed`); a `reserve` that
 * returns `false` halts it (`reservation_refused`). Either way nothing is sent.
 */
async function launch(ctx: RunnerContext, campaignId: string, run: RunState): Promise<RunState> {
  await ctx.runs.changed(campaignId, 'scheduled', run);
  const campaign = await ctx.store.getCampaign(campaignId);
  if (!campaign) return run;

  let count: number;
  try {
    count = await countAudience(await ctx.audienceFor(campaign));
  } catch (error) {
    const halted = await haltRun(ctx, campaignId, 'running', run.runAttempt, {
      kind: 'audience_failed',
      message: messageOf(error),
    });
    return halted ?? (await read(ctx, campaignId)).run;
  }

  const reserved = await ctx.recipients.reserve({
    campaignId,
    ...(campaign.tenantId === undefined ? {} : { tenantId: campaign.tenantId }),
    phoneNumberId: campaign.phoneNumberId,
    runAttempt: run.runAttempt,
    count,
  });
  if (!reserved) {
    const halted = await haltRun(ctx, campaignId, 'running', run.runAttempt, {
      kind: 'reservation_refused',
    });
    return halted ?? (await read(ctx, campaignId)).run;
  }

  await ctx.queue.add([
    enqueueJob(
      { campaignId, runAttempt: run.runAttempt, pass: run.pass, total: count },
      ctx.options.maxAttempts,
    ),
  ]);
  return run;
}

/** Pause a running campaign, or turn its rate-limit pause into a manual one. */
export async function pauseCampaign(ctx: RunnerContext, campaignId: string): Promise<RunState> {
  const before = await read(ctx, campaignId);
  const run = await ctx.store.transitionRun(campaignId, { kind: 'pause' });
  if (!run) throw await refused(ctx, campaignId, 'pause');
  await ctx.runs.changed(campaignId, before.run.status === 'paused' ? 'paused' : 'running', run);
  return run;
}

/** Resume a paused or halted campaign with a new pass over its audience. */
export async function resumeCampaign(ctx: RunnerContext, campaignId: string): Promise<RunState> {
  const before = await read(ctx, campaignId);
  const run = await ctx.store.transitionRun(campaignId, { kind: 'resume' });
  if (!run) throw await refused(ctx, campaignId, 'resume');
  await ctx.runs.changed(campaignId, before.run.status === 'halted' ? 'halted' : 'paused', run);
  await ctx.queue.add([
    enqueueJob({ campaignId, runAttempt: run.runAttempt, pass: run.pass }, ctx.options.maxAttempts),
  ]);
  return run;
}

/** Cancel a campaign for good, and skip every recipient not yet claimed. */
export async function cancelCampaign(ctx: RunnerContext, campaignId: string): Promise<RunState> {
  const before = await read(ctx, campaignId);
  const run = await ctx.store.transitionRun(campaignId, { kind: 'cancel' });
  if (!run) throw await refused(ctx, campaignId, 'cancel');
  await ctx.runs.changed(campaignId, before.run.status, run);
  await skipPending({ ...before, run }, ctx);
  return run;
}

/**
 * Record `skipped` (`cancelled`) every `queued` or `retrying` recipient of a
 * cancelled run. A recipient past its claim keeps its send's outcome; a send
 * job that runs later finds the run cancelled and skips its recipient itself.
 */
async function skipPending(campaign: Campaign, ctx: RunnerContext): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await ctx.store.listRecipients(campaign.id, {
      states: ['queued', 'retrying'],
      limit: 1000,
      cursor,
    });
    for (const record of page.recipients) {
      const change = await ctx.store.updateRecipient({
        campaignId: campaign.id,
        runAttempt: record.runAttempt,
        key: record.key,
        state: 'skipped',
        reason: 'cancelled',
        from: ['queued', 'retrying'],
      });
      if (!change) continue;
      await ctx.recipients.changed({
        campaign,
        previous: change.previous,
        record: change.record,
        source: 'run',
      });
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
}

/**
 * Apply a status webhook, report the recipient's change, and halt the run when
 * a `failed` status carries an error whose action is `halt-run`.
 */
export async function applyStatusUpdate(
  ctx: RunnerContext,
  update: StatusUpdate,
): Promise<ApplyStatusResult> {
  const parsed = parse(StatusUpdateSchema, update, 'Invalid status update');
  const { outcome, campaignId, recipientKey, state, previous, record, completed } =
    await ctx.store.applyStatus(parsed);
  if (campaignId !== undefined && record && previous !== undefined && previous !== record.state) {
    const campaign = await ctx.store.getCampaign(campaignId);
    if (campaign) {
      await ctx.recipients.changed({
        campaign,
        previous,
        record,
        source: 'status',
        pricing: parsed.pricing,
      });
      if (record.state === 'failed') await haltOnFailedStatus(ctx, campaign, record, parsed);
    }
  }
  if (campaignId !== undefined && completed)
    await ctx.runs.changed(campaignId, 'running', completed);
  return {
    outcome,
    ...(campaignId === undefined ? {} : { campaignId }),
    ...(recipientKey === undefined ? {} : { recipientKey }),
    ...(state === undefined ? {} : { state }),
  };
}

const HALTABLE: ReadonlySet<RunStatus> = new Set(['running', 'paused']);

async function haltOnFailedStatus(
  ctx: RunnerContext,
  campaign: Campaign,
  record: RecipientRecord,
  update: StatusUpdate,
): Promise<void> {
  const error = update.errors?.[0];
  if (!ctx.classify || !error) return;
  const decision = ctx.classify(error, { actions: ctx.options.actions });
  if (decision.action !== 'halt-run') return;
  const { run } = campaign;
  if (run.runAttempt !== record.runAttempt || !HALTABLE.has(run.status)) return;
  await haltRun(ctx, campaign.id, run.status, record.runAttempt, {
    kind: 'error',
    code: error.code,
    category: decision.category ?? classifyMetaError({ code: error.code }).category,
    message: error.message ?? error.title ?? `Meta error ${error.code}`,
  });
}
