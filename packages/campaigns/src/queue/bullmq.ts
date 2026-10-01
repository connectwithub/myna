import type { Redis, RedisOptions } from 'ioredis';
import { notImplemented } from '../internal/not-implemented.js';
import type { CloseOptions } from '../types.js';
import type { CampaignJob, CampaignQueue, JobResult, JobSpec } from './queue.js';

/** Options for {@link BullMqCampaignQueue}. */
export interface BullMqCampaignQueueOptions {
  /**
   * An ioredis connection, or the options to open one. A worker needs
   * `maxRetriesPerRequest: null`; BullMQ opens its own blocking connection.
   */
  readonly connection: Redis | RedisOptions;
  /** The BullMQ queue name. Default `myna-campaigns`. */
  readonly queueName?: string | undefined;
  /** BullMQ's key prefix. Default BullMQ's own, `bull`. */
  readonly prefix?: string | undefined;
}

/**
 * A {@link CampaignQueue} on BullMQ. Jobs are removed on completion and on
 * failure; `retry` results use BullMQ's attempts with a custom backoff, and
 * `defer` results move the job to delayed without spending an attempt. The
 * tick is a BullMQ job scheduler, so it runs once per interval across
 * processes.
 */
export class BullMqCampaignQueue implements CampaignQueue {
  constructor(options: BullMqCampaignQueueOptions) {
    void options;
  }

  async add(jobs: ReadonlyArray<JobSpec>): Promise<void> {
    void jobs;
    return notImplemented('BullMqCampaignQueue.add');
  }

  async process(
    handler: (job: CampaignJob) => Promise<JobResult>,
    options: { readonly concurrency: number },
  ): Promise<void> {
    void [handler, options];
    return notImplemented('BullMqCampaignQueue.process');
  }

  async every(
    name: string,
    intervalMs: number,
    data?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    void [name, intervalMs, data];
    return notImplemented('BullMqCampaignQueue.every');
  }

  async close(options?: CloseOptions): Promise<void> {
    void options;
    return notImplemented('BullMqCampaignQueue.close');
  }
}
