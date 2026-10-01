import { DelayedError, type Job, Queue, Worker } from 'bullmq';
import { Redis, type RedisOptions } from 'ioredis';
import type { CloseOptions } from '../types.js';
import { normaliseAttempts, thrownRetryDelayMs } from './attempts.js';
import type { CampaignJob, CampaignQueue, JobResult, JobSpec } from './queue.js';

/** Options for {@link BullMqCampaignQueue}. */
export interface BullMqCampaignQueueOptions {
  /**
   * An ioredis connection, the options to open one, or a Redis URL. One
   * connection can serve the store, the bucket and the queue. A connection the
   * queue opens (with `maxRetriesPerRequest: null`, as a worker needs) is
   * closed by {@link BullMqCampaignQueue.close}; one passed in is left to its
   * owner, and must itself have `maxRetriesPerRequest: null` for a worker.
   * BullMQ opens its own blocking connection from it. Its `keyPrefix` must be
   * unset: use `prefix`.
   */
  readonly connection: Redis | RedisOptions | string;
  /** The BullMQ queue name. Default `myna-campaigns`. No `:`. */
  readonly queueName?: string | undefined;
  /** BullMQ's key prefix: every key of the queue starts with `{prefix}:{queueName}:`. Default BullMQ's own, `bull`. */
  readonly prefix?: string | undefined;
}

/** The queue name when none is given. */
const DEFAULT_QUEUE_NAME = 'myna-campaigns';

/** The name of the backoff strategy every job uses. */
const BACKOFF_TYPE = 'myna';

/** How long {@link BullMqCampaignQueue.close} waits for running jobs by default, in ms. */
const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;

/** What the processor throws for a `retry` result, so the backoff strategy can read its delay. */
class RetryRequested extends Error {
  readonly delayMs: number;

  constructor(delayMs: number) {
    super(`Retry requested in ${delayMs} ms`);
    this.name = 'RetryRequested';
    this.delayMs = delayMs;
  }
}

/**
 * The wait before a job's next attempt: the delay a `retry` result asked for,
 * or, after a thrown error, 1 s doubling per failed attempt up to 60 s.
 */
function backoff(attemptsMade: number, _type?: string, error?: Error): number {
  if (error instanceof RetryRequested) return error.delayMs;
  return thrownRetryDelayMs(attemptsMade);
}

/**
 * A {@link CampaignQueue} on BullMQ. Jobs are removed on completion and on
 * failure; `retry` results use BullMQ's attempts with a custom backoff, and
 * `defer` results move the job to delayed without spending an attempt. The
 * tick is a BullMQ job scheduler, so it runs once per interval across
 * processes.
 *
 * Every job gets the same options, which callers cannot change: its id,
 * `attempts` from the job (default 1), the custom backoff, `removeOnComplete`
 * and `removeOnFail`. So a finished job never blocks a new job with its id.
 *
 * ```ts
 * const queue = new BullMqCampaignQueue({ connection: process.env.REDIS_URL });
 * ```
 */
export class BullMqCampaignQueue implements CampaignQueue {
  readonly #name: string;
  readonly #prefix: string | undefined;
  readonly #source: Redis | RedisOptions | string;
  #owned: Redis | undefined;
  #queue: Queue | undefined;
  #worker: Worker | undefined;
  #closing: Promise<void> | undefined;
  readonly #active = new Set<Promise<void>>();

  /**
   * Build a queue on a connection. Nothing connects until the first call.
   *
   * @throws {RangeError} when the queue name is empty or holds `:`, or the
   *   connection has a `keyPrefix`.
   */
  constructor(options: BullMqCampaignQueueOptions) {
    const name = options.queueName ?? DEFAULT_QUEUE_NAME;
    if (name === '' || name.includes(':')) throw new RangeError(`Invalid queue name: ${name}`);
    const { connection } = options;
    const keyPrefix =
      typeof connection === 'string'
        ? undefined
        : isConnection(connection)
          ? connection.options?.keyPrefix
          : connection.keyPrefix;
    if (keyPrefix) {
      throw new RangeError('The connection has a keyPrefix; give the queue a prefix instead');
    }
    this.#name = name;
    this.#prefix = options.prefix;
    this.#source = options.connection;
  }

  /**
   * Add jobs with `addBulk`. A job whose id is waiting, delayed or running is
   * ignored by BullMQ.
   *
   * @throws {RangeError} when a job id is empty or holds `:`, before anything is added.
   * @throws {Error} after {@link BullMqCampaignQueue.close}.
   */
  async add(jobs: ReadonlyArray<JobSpec>): Promise<void> {
    for (const job of jobs) {
      if (job.id === '' || job.id.includes(':')) throw new RangeError(`Invalid job id: ${job.id}`);
    }
    if (jobs.length === 0) return;
    await this.#getQueue().addBulk(
      jobs.map((job) => ({
        name: job.name,
        data: job.data,
        opts: {
          jobId: job.id,
          attempts: normaliseAttempts({ attempts: job.attempts }).attempts,
          backoff: { type: BACKOFF_TYPE },
          removeOnComplete: true,
          removeOnFail: true,
          ...(job.delayMs !== undefined && job.delayMs > 0 ? { delay: job.delayMs } : {}),
        },
      })),
    );
  }

  /**
   * Start a BullMQ worker that runs `handler`, at most `concurrency` jobs at a
   * time in this process.
   *
   * @throws {Error} when called twice, or after {@link BullMqCampaignQueue.close}.
   */
  async process(
    handler: (job: CampaignJob) => Promise<JobResult>,
    options: { readonly concurrency: number },
  ): Promise<void> {
    this.#checkOpen();
    if (this.#worker) throw new Error('The queue is already processing');
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
      throw new RangeError('concurrency must be a positive integer');
    }
    const run = async (job: Job, token?: string): Promise<void> => {
      const result = await handler(toCampaignJob(job));
      if (result.kind === 'done') return;
      if (result.kind === 'retry') throw new RetryRequested(Math.max(0, result.delayMs));
      await job.moveToDelayed(Math.max(result.untilMs, Date.now()), token);
      throw new DelayedError();
    };
    const processor = async (job: Job, token?: string): Promise<void> => {
      const running = run(job, token);
      this.#active.add(running);
      try {
        await running;
      } finally {
        this.#active.delete(running);
      }
    };
    const worker = new Worker(this.#name, processor, {
      connection: this.#connection(),
      ...(this.#prefix === undefined ? {} : { prefix: this.#prefix }),
      concurrency: options.concurrency,
      settings: { backoffStrategy: backoff },
    });
    // Connection errors are retried by BullMQ itself; without a listener they would be thrown.
    worker.on('error', () => {});
    this.#worker = worker;
    await worker.waitUntilReady();
  }

  /**
   * Run a job named `name` every `intervalMs` through a BullMQ job scheduler
   * with the same id, so it runs once per interval across every process that
   * shares the queue. Calling it again replaces the schedule.
   *
   * @throws {RangeError} when `name` holds `:` or `intervalMs` is not a positive number.
   */
  async every(
    name: string,
    intervalMs: number,
    data: Readonly<Record<string, unknown>> = {},
  ): Promise<void> {
    this.#checkOpen();
    if (name === '' || name.includes(':')) throw new RangeError(`Invalid schedule name: ${name}`);
    if (!(intervalMs > 0) || !Number.isFinite(intervalMs)) {
      throw new RangeError('intervalMs must be a positive number');
    }
    await this.#getQueue().upsertJobScheduler(
      name,
      { every: intervalMs },
      { name, data, opts: { attempts: 1, removeOnComplete: true, removeOnFail: true } },
    );
  }

  /**
   * Stop the worker from taking jobs, wait up to `timeoutMs` (default 10 000)
   * for the running ones, then close it (without waiting further for a job
   * still running, whose lock then expires so another worker takes it), and
   * close the queue and any connection it opened itself. Calling it again
   * returns the same promise.
   */
  async close(options: CloseOptions = {}): Promise<void> {
    this.#closing ??= this.#shutdown(options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);
    return this.#closing;
  }

  async #shutdown(timeoutMs: number): Promise<void> {
    const worker = this.#worker;
    if (worker) {
      await worker.pause(true).catch(() => undefined);
      const finished = await settledWithin([...this.#active], timeoutMs);
      await worker.close(!finished);
    }
    await this.#queue?.close();
    if (this.#owned) await this.#owned.quit().catch(() => undefined);
  }

  #checkOpen(): void {
    if (this.#closing) throw new Error('The queue is closed');
  }

  #getQueue(): Queue {
    this.#checkOpen();
    this.#queue ??= new Queue(this.#name, {
      connection: this.#connection(),
      ...(this.#prefix === undefined ? {} : { prefix: this.#prefix }),
    });
    return this.#queue;
  }

  /**
   * The connection the queue and the worker use: the caller's, shared, or one
   * opened here from a URL or options, with `maxRetriesPerRequest: null` as a
   * worker needs, and closed with the queue.
   */
  #connection(): Redis {
    const source = this.#source;
    if (typeof source !== 'string' && isConnection(source)) return source;
    this.#owned ??=
      typeof source === 'string'
        ? new Redis(source, { maxRetriesPerRequest: null })
        : new Redis({ ...source, maxRetriesPerRequest: null });
    return this.#owned;
  }
}

/** True for an ioredis connection, false for options. */
function isConnection(value: Redis | RedisOptions): value is Redis {
  return (
    typeof (value as Redis).duplicate === 'function' &&
    typeof (value as Redis).sendCommand === 'function'
  );
}

/** Whether every promise settles within `timeoutMs`. */
async function settledWithin(
  promises: ReadonlyArray<Promise<unknown>>,
  timeoutMs: number,
): Promise<boolean> {
  if (promises.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    Promise.allSettled(promises).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  return settled;
}

function toCampaignJob(job: Job): CampaignJob {
  const data = job.data as unknown;
  return {
    id: job.id ?? '',
    name: job.name,
    data:
      typeof data === 'object' && data !== null ? (data as Readonly<Record<string, unknown>>) : {},
    ...normaliseAttempts({ attemptsMade: job.attemptsMade, attempts: job.opts.attempts }),
  };
}
