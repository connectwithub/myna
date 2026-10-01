import type { CloseOptions } from '../types.js';
import { normaliseAttempts, thrownRetryDelayMs } from './attempts.js';
import type { CampaignJob, CampaignQueue, JobResult, JobSpec } from './queue.js';

/** How long {@link MemoryCampaignQueue.close} waits for running jobs by default, in ms. */
const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;

type Timer = ReturnType<typeof setTimeout>;

interface MemoryJob {
  readonly id: string;
  readonly name: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly attempts: number;
  readonly recurring: boolean;
  attemptsMade: number;
  state: 'waiting' | 'delayed' | 'active';
  /** Bumped on every delivery and stall; a delivery whose number is stale is ignored when it ends. */
  delivery: number;
  timer: Timer | undefined;
}

/**
 * An in-process {@link CampaignQueue} with BullMQ's semantics, for tests and
 * single-process use. Jobs live in memory and are lost when the process ends.
 *
 * - An id that is waiting, delayed or running is not added again; once the job
 *   is finished and removed, it can be.
 * - `attemptsMade` is 0 during the first attempt and goes up by one per `retry`
 *   result or thrown error; `defer` and a stall leave it unchanged.
 * - A `retry` or a throw on the last attempt removes the job.
 * - Data goes through JSON, as it would through Redis.
 *
 * Two test controls go with it: {@link MemoryCampaignQueue.idle} and
 * {@link MemoryCampaignQueue.stall}.
 */
export class MemoryCampaignQueue implements CampaignQueue {
  readonly #jobs = new Map<string, MemoryJob>();
  readonly #ready: string[] = [];
  readonly #schedules = new Map<string, Timer>();
  readonly #running = new Set<Promise<void>>();
  readonly #idleWaiters: Array<() => void> = [];
  #handler: ((job: CampaignJob) => Promise<JobResult>) | undefined;
  #concurrency = 0;
  #slotsInUse = 0;
  /** Jobs that are not recurring, in any state. */
  #pending = 0;
  #closed = false;

  /** @throws {Error} after {@link MemoryCampaignQueue.close}. */
  async add(jobs: ReadonlyArray<JobSpec>): Promise<void> {
    if (this.#closed) throw new Error('The queue is closed');
    for (const added of jobs) this.#addOne(added, false);
    this.#pump();
  }

  /**
   * Start running jobs.
   *
   * @throws {RangeError} when `concurrency` is not a positive integer.
   * @throws {Error} when called twice, or after {@link MemoryCampaignQueue.close}.
   */
  async process(
    handler: (job: CampaignJob) => Promise<JobResult>,
    options: { readonly concurrency: number },
  ): Promise<void> {
    if (this.#closed) throw new Error('The queue is closed');
    if (this.#handler) throw new Error('The queue is already processing');
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
      throw new RangeError('concurrency must be a positive integer');
    }
    this.#handler = handler;
    this.#concurrency = options.concurrency;
    this.#pump();
  }

  /**
   * Add a job named `name` every `intervalMs`, first after one interval. An
   * occurrence is skipped while the previous one is still waiting or running.
   *
   * @throws {RangeError} when `intervalMs` is not a positive number.
   */
  async every(
    name: string,
    intervalMs: number,
    data: Readonly<Record<string, unknown>> = {},
  ): Promise<void> {
    if (this.#closed) throw new Error('The queue is closed');
    if (!(intervalMs > 0) || !Number.isFinite(intervalMs)) {
      throw new RangeError('intervalMs must be a positive number');
    }
    const existing = this.#schedules.get(name);
    if (existing) clearInterval(existing);
    const timer = setInterval(() => {
      if (this.#closed) return;
      this.#addOne({ id: `every|${name}`, name, data }, true);
      this.#pump();
    }, intervalMs);
    this.#schedules.set(name, timer);
  }

  /**
   * Stop: no job starts after this, schedules and delayed jobs are dropped, and
   * running jobs get up to `timeoutMs` (default 10 000) to finish.
   */
  async close(options: CloseOptions = {}): Promise<void> {
    this.#closed = true;
    for (const timer of this.#schedules.values()) clearInterval(timer);
    this.#schedules.clear();
    for (const job of this.#jobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      job.timer = undefined;
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    let timer: Timer | undefined;
    await Promise.race([
      Promise.allSettled([...this.#running]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    this.#releaseIdleWaiters(true);
  }

  /**
   * Resolve once no job is waiting, delayed or running, apart from the next
   * occurrence of an {@link MemoryCampaignQueue.every} schedule. A test control.
   */
  idle(): Promise<void> {
    return new Promise((resolve) => {
      this.#idleWaiters.push(resolve);
      this.#releaseIdleWaiters(false);
    });
  }

  /**
   * Deliver a running job again, as BullMQ does when a worker loses a job's
   * lock: the job goes back to waiting and runs again with the same
   * `attemptsMade`, while the first delivery goes on; whatever the first
   * delivery returns is then ignored. A test control.
   *
   * @returns false when no job with this id is running.
   */
  stall(jobId: string): boolean {
    const job = this.#jobs.get(jobId);
    if (job?.state !== 'active') return false;
    job.delivery += 1;
    job.state = 'waiting';
    this.#ready.push(job.id);
    this.#pump();
    return true;
  }

  #addOne(added: JobSpec, recurring: boolean): void {
    if (this.#jobs.has(added.id)) return;
    const { attempts } = normaliseAttempts({ attempts: added.attempts });
    const job: MemoryJob = {
      id: added.id,
      name: added.name,
      data: JSON.parse(JSON.stringify(added.data)) as Record<string, unknown>,
      attempts,
      recurring,
      attemptsMade: 0,
      state: 'waiting',
      delivery: 0,
      timer: undefined,
    };
    this.#jobs.set(job.id, job);
    if (!recurring) this.#pending += 1;
    this.#schedule(job, added.delayMs ?? 0);
  }

  #schedule(job: MemoryJob, delayMs: number): void {
    if (delayMs <= 0) {
      job.state = 'waiting';
      this.#ready.push(job.id);
      return;
    }
    job.state = 'delayed';
    if (this.#closed) return;
    job.timer = setTimeout(() => {
      job.timer = undefined;
      if (this.#jobs.get(job.id) !== job) return;
      job.state = 'waiting';
      this.#ready.push(job.id);
      this.#pump();
    }, delayMs);
  }

  #pump(): void {
    const handler = this.#handler;
    while (!this.#closed && handler && this.#slotsInUse < this.#concurrency) {
      const id = this.#ready.shift();
      if (id === undefined) break;
      const job = this.#jobs.get(id);
      if (job?.state !== 'waiting') continue;
      this.#deliver(job, handler);
    }
    this.#releaseIdleWaiters(false);
  }

  #deliver(job: MemoryJob, handler: (job: CampaignJob) => Promise<JobResult>): void {
    job.state = 'active';
    job.delivery += 1;
    const delivery = job.delivery;
    this.#slotsInUse += 1;
    const view: CampaignJob = Object.freeze({
      id: job.id,
      name: job.name,
      data: JSON.parse(JSON.stringify(job.data)) as Record<string, unknown>,
      attemptsMade: job.attemptsMade,
      attempts: job.attempts,
    });
    const run = (async () => {
      let result: JobResult | undefined;
      try {
        result = await handler(view);
      } catch {
        result = undefined;
      }
      this.#slotsInUse -= 1;
      if (job.delivery === delivery && this.#jobs.get(job.id) === job) this.#settle(job, result);
    })();
    this.#running.add(run);
    void run.finally(() => {
      this.#running.delete(run);
      this.#pump();
    });
  }

  /** Apply a delivery's result; `undefined` stands for a thrown error. */
  #settle(job: MemoryJob, result: JobResult | undefined): void {
    switch (result?.kind) {
      case 'done':
        this.#remove(job);
        return;
      case 'defer':
        this.#schedule(job, Math.max(0, result.untilMs - Date.now()));
        return;
      case 'retry':
        this.#retry(job, Math.max(0, result.delayMs));
        return;
      default:
        this.#retry(job, thrownRetryDelayMs(job.attemptsMade + 1));
    }
  }

  #retry(job: MemoryJob, delayMs: number): void {
    job.attemptsMade += 1;
    if (job.attemptsMade >= job.attempts) {
      this.#remove(job);
      return;
    }
    this.#schedule(job, delayMs);
  }

  #remove(job: MemoryJob): void {
    if (job.timer) clearTimeout(job.timer);
    this.#jobs.delete(job.id);
    if (!job.recurring) this.#pending -= 1;
  }

  #releaseIdleWaiters(force: boolean): void {
    if (this.#idleWaiters.length === 0) return;
    if (!force && (this.#pending > 0 || this.#running.size > 0)) return;
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }
}
