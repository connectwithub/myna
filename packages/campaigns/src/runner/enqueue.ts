/**
 * The enqueuer: one job per pass of a run attempt, `e|{campaignId}|{runAttempt}|{pass}`.
 *
 * It reads the audience from the start in batches of `batchSize`, validates
 * each recipient, asks the store which keys still need a send (new ones, and
 * `queued` or `retrying` ones), and adds one send job per key in one call.
 * Recipients that fail validation are recorded `skipped` (`invalid_recipient`).
 * At the end of the audience it finishes the pass, which skips the pending
 * recipients this pass did not see and completes the run if nothing is left.
 *
 * Backpressure: before each batch, the enqueuer checks how many recipients are
 * pending. Once `maxOutstanding` are, it defers itself rather than wait in a
 * worker slot, so send jobs can drain even with a concurrency of 1. Pending
 * recipients left from an earlier pass (stranded by a pause or a halt) do not
 * count against the window until this pass re-adds them, so they cannot block
 * the pass that is meant to send them.
 *
 * Between deliveries, a process keeps its place in the audience in memory. A
 * delivery in another process, or after a restart, reads the audience from the
 * start again; job ids and records make the repeat harmless.
 */
import { createHash } from 'node:crypto';
import { MynaError } from '@mynakit/cloud-api';
import { z } from 'zod';
import { defaultRecipientKey, enqueueJobId, isRecipientKey } from '../ids.js';
import { JOB_NAMES, sendJob } from '../internal/contracts.js';
import { isFinalAttempt, normaliseAttempts } from '../queue/attempts.js';
import type { CampaignJob, JobResult, JobSpec } from '../queue/queue.js';
import { CampaignIdSchema, CampaignRecipientSchema } from '../schemas.js';
import { pendingOf } from '../status.js';
import type { Audience, Campaign, CampaignRecipient, RecipientRecord } from '../types.js';
import {
  DONE,
  deferForClose,
  deferUntil,
  haltRun,
  messageOf,
  type RunnerContext,
} from './context.js';

/** The data of an enqueuer job. */
export interface EnqueueJobData {
  /** The campaign id. */
  readonly campaignId: string;
  /** The run attempt. */
  readonly runAttempt: number;
  /** The pass of the run attempt. */
  readonly pass: number;
  /** The audience count read when the run started, so the first pass need not count again. */
  readonly total?: number | undefined;
}

const EnqueueJobDataSchema = z.object({
  campaignId: CampaignIdSchema,
  runAttempt: z.number().int().min(1),
  pass: z.number().int().min(1),
  total: z.number().int().min(0).optional(),
});

/** Read an enqueuer job's data, or `undefined` when it is not an enqueuer job's. */
export function parseEnqueueJobData(data: unknown): EnqueueJobData | undefined {
  const result = EnqueueJobDataSchema.safeParse(data);
  return result.success ? result.data : undefined;
}

/** The enqueuer job of one pass, with the fixed id `e|{campaignId}|{runAttempt}|{pass}`. */
export function enqueueJob(data: EnqueueJobData, attempts: number): JobSpec {
  return {
    id: enqueueJobId(data.campaignId, data.runAttempt, data.pass),
    name: JOB_NAMES.enqueue,
    data: {
      campaignId: data.campaignId,
      runAttempt: data.runAttempt,
      pass: data.pass,
      ...(data.total === undefined ? {} : { total: data.total }),
    },
    attempts,
  };
}

/**
 * The key a recipient that failed validation is recorded under: its own key
 * when that is valid, else the default key from its `to` when that is valid,
 * else a stand-in, `invalid.` and a hash of the entry, the same on every pass.
 */
export function invalidRecipientKey(entry: unknown): string {
  if (typeof entry === 'object' && entry !== null) {
    const { key, to } = entry as { key?: unknown; to?: unknown };
    if (isRecipientKey(key)) return key;
    if (key === undefined && typeof to === 'string') {
      const fallback = defaultRecipientKey(to);
      if (isRecipientKey(fallback)) return fallback;
    }
  }
  return `invalid.${createHash('sha256').update(describe(entry)).digest('hex').slice(0, 40)}`;
}

/** An audience count, checked: a whole number, 0 or more. */
export async function countAudience(audience: Audience): Promise<number> {
  const count = await audience.count();
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new MynaError(
      `The audience count must be a whole number, 0 or more; got ${String(count)}`,
      {
        retryable: false,
      },
    );
  }
  return count;
}

// ---------------------------------------------------------------------------
// Where a pass is in the audience
// ---------------------------------------------------------------------------

/** How long a process keeps its place in an audience for a deferred enqueuer, in ms. */
const CURSOR_IDLE_MS = 10 * 60 * 1000;

interface Cursor {
  readonly runAttempt: number;
  readonly pass: number;
  readonly iterator: AsyncIterator<CampaignRecipient>;
  exhausted: boolean;
  /** Pending recipients of earlier passes not yet re-added by this pass: room above `maxOutstanding`. */
  stranded: number;
}

type Timer = ReturnType<typeof setTimeout>;

/** The places in their audiences of this process's deferred enqueuer jobs. */
export class EnqueueCursors {
  readonly #entries = new Map<string, { readonly cursor: Cursor; readonly timer: Timer }>();

  /** Take the place kept for a job, if it is for this attempt and pass. */
  take(jobId: string, runAttempt: number, pass: number): Cursor | undefined {
    const entry = this.#entries.get(jobId);
    if (!entry) return undefined;
    this.#entries.delete(jobId);
    clearTimeout(entry.timer);
    if (entry.cursor.runAttempt === runAttempt && entry.cursor.pass === pass) return entry.cursor;
    void release(entry.cursor);
    return undefined;
  }

  /** Let go of the place kept for a job, if any. */
  drop(jobId: string): void {
    const entry = this.#entries.get(jobId);
    if (!entry) return;
    this.#entries.delete(jobId);
    clearTimeout(entry.timer);
    void release(entry.cursor);
  }

  /** Keep a job's place until its next delivery, or until it has been idle too long. */
  keep(jobId: string, cursor: Cursor): void {
    const previous = this.#entries.get(jobId);
    if (previous) {
      clearTimeout(previous.timer);
      if (previous.cursor !== cursor) void release(previous.cursor);
    }
    const timer = setTimeout(() => {
      if (this.#entries.get(jobId)?.cursor !== cursor) return;
      this.#entries.delete(jobId);
      void release(cursor);
    }, CURSOR_IDLE_MS);
    timer.unref?.();
    this.#entries.set(jobId, { cursor, timer });
  }

  /** Let go of every place kept. */
  async releaseAll(): Promise<void> {
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    for (const entry of entries) clearTimeout(entry.timer);
    await Promise.all(entries.map((entry) => release(entry.cursor)));
  }
}

async function release(cursor: Cursor): Promise<void> {
  if (cursor.exhausted) return;
  cursor.exhausted = true;
  try {
    await cursor.iterator.return?.();
  } catch {
    // The audience's own clean-up failed; nothing depends on it.
  }
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

/** An error from the application's audience: resolving it, counting it or reading it. */
class AudienceError extends Error {
  constructor(readonly original: unknown) {
    super(messageOf(original));
  }
}

async function fromAudience<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw new AudienceError(error);
  }
}

/** Whether a pass goes on, stops, or waits for a rate-limit pause to end. */
function passState(
  campaign: Campaign | undefined,
  data: EnqueueJobData,
): 'go' | 'stop' | JobResult {
  if (!campaign) return 'stop';
  const { run } = campaign;
  if (run.runAttempt !== data.runAttempt || run.pass !== data.pass) return 'stop';
  if (run.status === 'running') return 'go';
  if (run.status === 'paused' && run.pauseReason === 'rate_limit' && run.resumeAt !== undefined) {
    return deferUntil(run.resumeAt);
  }
  return 'stop';
}

/** How long an enqueuer held back by `maxOutstanding` waits before it looks again, in ms. */
function backpressureDelayMs(batchSize: number): number {
  return Math.min(1000, Math.max(50, batchSize * 2));
}

/** Run one enqueuer job. */
export async function runEnqueueJob(
  ctx: RunnerContext,
  cursors: EnqueueCursors,
  job: CampaignJob,
): Promise<JobResult> {
  const data = parseEnqueueJobData(job.data);
  if (!data) {
    await ctx.report({
      source: 'job',
      error: new MynaError(`Job ${job.id} does not hold an enqueuer job's data`, {
        retryable: false,
      }),
    });
    return DONE;
  }
  if (ctx.signal.aborted) return deferForClose();
  let campaign = await ctx.store.getCampaign(data.campaignId);
  const first = passState(campaign, data);
  if (first === 'stop' || !campaign) {
    cursors.drop(job.id);
    return DONE;
  }
  if (first !== 'go') return first;

  let cursor = cursors.take(job.id, data.runAttempt, data.pass);
  try {
    if (!cursor) {
      cursor = await openCursor(ctx, campaign, data);
      if (!cursor) return DONE;
    }
    const { maxOutstanding, batchSize } = ctx.options;
    for (;;) {
      const state = passState(campaign, data);
      if (state === 'stop' || !campaign) {
        await release(cursor);
        return DONE;
      }
      if (state !== 'go') {
        cursors.keep(job.id, cursor);
        return state;
      }
      if (ctx.signal.aborted) {
        await release(cursor);
        return deferForClose();
      }
      if (pendingOf(campaign.counters) >= maxOutstanding + Math.max(0, cursor.stranded)) {
        cursors.keep(job.id, cursor);
        return { kind: 'defer', untilMs: Date.now() + backpressureDelayMs(batchSize) };
      }
      const batch = await readBatch(cursor, batchSize);
      if (batch.length > 0 && !(await enqueueBatch(ctx, campaign, data, cursor, batch))) {
        await release(cursor);
        return DONE;
      }
      if (cursor.exhausted) {
        await finishPass(ctx, campaign, data);
        return DONE;
      }
      campaign = await ctx.store.getCampaign(data.campaignId);
    }
  } catch (error) {
    if (cursor) await release(cursor);
    if (error instanceof AudienceError) return audienceFailed(ctx, job, data, error.original);
    throw error;
  }
}

/** Resolve the audience, record its count for the pass, and start reading it. `undefined` when the pass is stale. */
async function openCursor(
  ctx: RunnerContext,
  campaign: Campaign,
  data: EnqueueJobData,
): Promise<Cursor | undefined> {
  const audience = await fromAudience(() => ctx.audienceFor(campaign));
  if (campaign.run.total === undefined) {
    const total = data.total ?? (await fromAudience(() => countAudience(audience)));
    const set = await ctx.store.transitionRun(data.campaignId, {
      kind: 'set-total',
      runAttempt: data.runAttempt,
      pass: data.pass,
      total,
    });
    if (!set) return undefined;
  }
  const iterator = await fromAudience(() => audience[Symbol.asyncIterator]());
  return {
    runAttempt: data.runAttempt,
    pass: data.pass,
    iterator,
    exhausted: false,
    stranded: pendingOf(campaign.counters),
  };
}

async function readBatch(cursor: Cursor, size: number): Promise<unknown[]> {
  const batch: unknown[] = [];
  while (batch.length < size) {
    const next = await fromAudience(() => cursor.iterator.next());
    if (next.done) {
      cursor.exhausted = true;
      break;
    }
    batch.push(next.value);
  }
  return batch;
}

/** Enqueue one batch. Returns false when the pass is stale and must stop. */
async function enqueueBatch(
  ctx: RunnerContext,
  campaign: Campaign,
  data: EnqueueJobData,
  cursor: Cursor,
  batch: ReadonlyArray<unknown>,
): Promise<boolean> {
  const valid = new Map<string, z.output<typeof CampaignRecipientSchema>>();
  const invalid = new Set<string>();
  for (const entry of batch) {
    const parsed = CampaignRecipientSchema.safeParse(entry);
    if (parsed.success) {
      const key = parsed.data.key ?? defaultRecipientKey(parsed.data.to);
      if (isRecipientKey(key)) {
        if (!valid.has(key)) valid.set(key, parsed.data);
        continue;
      }
    }
    invalid.add(invalidRecipientKey(entry));
  }
  for (const key of valid.keys()) invalid.delete(key);

  const result = await ctx.store.enqueueRecipients(data.campaignId, data.runAttempt, data.pass, [
    ...valid.keys(),
  ]);
  if (!result) return false;

  for (const key of invalid) {
    const change = await ctx.store.updateRecipient({
      campaignId: data.campaignId,
      runAttempt: data.runAttempt,
      key,
      state: 'skipped',
      reason: 'invalid_recipient',
      from: [null],
      pass: data.pass,
    });
    if (!change) continue;
    await ctx.recipients.changed({
      campaign,
      previous: change.previous,
      record: change.record,
      source: 'run',
    });
    if (change.completed) await ctx.runs.changed(data.campaignId, 'running', change.completed);
  }

  const jobs: JobSpec[] = [];
  for (const key of result.keys) {
    const recipient = valid.get(key);
    if (!recipient) continue;
    jobs.push(
      sendJob(
        {
          campaignId: data.campaignId,
          runAttempt: data.runAttempt,
          recipientKey: key,
          to: recipient.to,
          header: recipient.header,
          body: recipient.body,
          buttons: recipient.buttons,
        },
        ctx.options.maxAttempts,
      ),
    );
  }
  if (jobs.length > 0) await ctx.queue.add(jobs);
  cursor.stranded -= result.keys.length - result.created;
  return true;
}

/** End the pass: skip what it did not see, report those changes, and the completion if it came. */
async function finishPass(
  ctx: RunnerContext,
  campaign: Campaign,
  data: EnqueueJobData,
): Promise<void> {
  const earlier = await pendingFromEarlierPasses(ctx, data);
  const result = await ctx.store.finishPass(data.campaignId, data.runAttempt, data.pass);
  if (!result) return;
  const now = Date.now();
  for (const key of result.skipped) {
    const before = earlier.get(key);
    const record: RecipientRecord = {
      ...(before ?? {
        campaignId: data.campaignId,
        runAttempt: data.runAttempt,
        key,
        pass: data.pass - 1,
      }),
      state: 'skipped',
      reason: 'not_in_audience',
      updatedAt: now,
    };
    await ctx.recipients.changed({
      campaign,
      previous: before?.state ?? 'retrying',
      record,
      source: 'run',
    });
  }
  if (result.completed) await ctx.runs.changed(data.campaignId, 'running', result.completed);
}

/** The `queued` and `retrying` records an earlier pass stamped: the ones the end of this pass may skip. */
async function pendingFromEarlierPasses(
  ctx: RunnerContext,
  data: EnqueueJobData,
): Promise<Map<string, RecipientRecord>> {
  const found = new Map<string, RecipientRecord>();
  if (data.pass <= 1) return found;
  let cursor: string | undefined;
  do {
    const page = await ctx.store.listRecipients(data.campaignId, {
      states: ['queued', 'retrying'],
      limit: 1000,
      cursor,
    });
    for (const record of page.recipients) {
      if (record.pass < data.pass) found.set(record.key, record);
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return found;
}

/**
 * The audience could not be resolved or read. The job is tried again with a
 * backoff while it has attempts left; on its last attempt the run halts
 * (`audience_failed`).
 */
async function audienceFailed(
  ctx: RunnerContext,
  job: CampaignJob,
  data: EnqueueJobData,
  error: unknown,
): Promise<JobResult> {
  if (!isFinalAttempt(normaliseAttempts(job))) throw error;
  await ctx.report({ source: 'job', campaignId: data.campaignId, error });
  const campaign = await ctx.store.getCampaign(data.campaignId);
  const run = campaign?.run;
  if (run && run.runAttempt === data.runAttempt && run.pass === data.pass) {
    await haltRun(ctx, data.campaignId, run.status, data.runAttempt, {
      kind: 'audience_failed',
      message: messageOf(error),
    });
  }
  return DONE;
}

function describe(entry: unknown): string {
  try {
    return JSON.stringify(entry) ?? String(entry);
  } catch {
    return Object.prototype.toString.call(entry);
  }
}
