import type { CloseOptions } from '../types.js';

/**
 * A job to add to a {@link CampaignQueue}. The id is deterministic: while a job
 * with the same id is waiting, delayed or running, adding it again does
 * nothing. Once that job has finished, the id is free again.
 */
export interface JobSpec {
  /** The job id. It never contains `:`. */
  readonly id: string;
  /** The kind of job, e.g. `send`. The handler dispatches on it. */
  readonly name: string;
  /** The job's data, JSON-serialisable. It never holds an access token. */
  readonly data: Readonly<Record<string, unknown>>;
  /** Attempts in all, including the first. Default 1. */
  readonly attempts?: number | undefined;
  /** Run the job no earlier than this many ms from now. Default 0. */
  readonly delayMs?: number | undefined;
}

/** A job as a {@link CampaignQueue} hands it to the handler. */
export interface CampaignJob {
  /** The job id. */
  readonly id: string;
  /** The kind of job. */
  readonly name: string;
  /** The job's data. */
  readonly data: Readonly<Record<string, unknown>>;
  /**
   * Finished attempts that failed: 0 while the first attempt runs, then one more
   * each time a `retry` result or a thrown error sends the job round again. A
   * `defer` result, or the job being delivered again after its worker lost it,
   * leaves it unchanged.
   */
  readonly attemptsMade: number;
  /** Attempts in all, including the first. */
  readonly attempts: number;
}

/**
 * What a handler tells the queue to do with a job.
 *
 * - `done`: remove the job
 * - `retry`: spend an attempt and run it again after `delayMs`; with no attempt
 *   left, remove it
 * - `defer`: run it again at `untilMs` (epoch ms) without spending an attempt
 *
 * A handler that throws spends an attempt, as `retry` does, after a backoff
 * that grows with the attempts made.
 */
export type JobResult =
  | {
      /** The job is finished. */
      readonly kind: 'done';
    }
  | {
      /** Run the job again after a delay, spending an attempt. */
      readonly kind: 'retry';
      /** How long to wait, in ms. */
      readonly delayMs: number;
    }
  | {
      /** Run the job again later, without spending an attempt. */
      readonly kind: 'defer';
      /** When to run it, in epoch ms. */
      readonly untilMs: number;
    };

/**
 * Where campaign jobs wait and run. Jobs are removed when they finish, whether
 * they succeeded or not, so a finished job never blocks a new one with its id.
 * A job whose worker died or lost it is delivered again; the handler must cope
 * with running twice.
 */
export interface CampaignQueue {
  /** Add jobs. A job whose id is waiting, delayed or running is ignored. */
  add(jobs: ReadonlyArray<JobSpec>): Promise<void>;
  /**
   * Start running jobs with `handler`, at most `concurrency` at a time in this
   * process. Call it once.
   */
  process(
    handler: (job: CampaignJob) => Promise<JobResult>,
    options: {
      /** Jobs run at once in this process. */
      readonly concurrency: number;
    },
  ): Promise<void>;
  /**
   * Run a job named `name` every `intervalMs`, once across all processes that
   * share the queue. Calling it again with the same name replaces the schedule.
   */
  every(name: string, intervalMs: number, data?: Readonly<Record<string, unknown>>): Promise<void>;
  /**
   * Stop taking jobs, wait for the running ones up to `timeoutMs`, and release
   * the queue's resources.
   */
  close(options?: CloseOptions): Promise<void>;
}
