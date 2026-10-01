import type { Redis, RedisOptions } from 'ioredis';
import { notImplemented } from '../internal/not-implemented.js';
import type {
  Campaign,
  CampaignCounters,
  ListRecipientsOptions,
  RecipientRecord,
  RunState,
  StatusUpdate,
} from '../types.js';
import type { CampaignStore, ClaimResult, RecipientUpdate, RunTransition } from './store.js';

/** Options for {@link RedisCampaignStore}. */
export interface RedisCampaignStoreOptions {
  /** An ioredis connection, or the options to open one. One connection can serve the store, the bucket and the queue. */
  readonly connection: Redis | RedisOptions;
  /** Prefix of every key. Default `myna:campaigns`. */
  readonly prefix?: string | undefined;
  /** How long a completed or cancelled campaign's keys live, in ms. Default 30 days. */
  readonly retentionMs?: number | undefined;
  /** How long a status for an unknown message id waits for its send, in ms. Default 10 minutes. */
  readonly parkedStatusTtlMs?: number | undefined;
}

/**
 * A {@link CampaignStore} on Redis, shared by every process. Each recipient
 * change, with its counter deltas, the run's `failureStreak` (raised only by a
 * `failed` marked `countsTowardBreaker`, reset by `sent`) and the completion
 * check, is one Lua script; each run transition, with `limitPauses`, is one
 * conditional write. Redis must run with `maxmemory-policy noeviction`: an
 * evicted record would let a resume send again.
 */
export class RedisCampaignStore implements CampaignStore {
  constructor(options: RedisCampaignStoreOptions) {
    void options;
  }

  async createCampaign(input: Omit<Campaign, 'run' | 'counters'>): Promise<Campaign> {
    void input;
    return notImplemented('RedisCampaignStore.createCampaign');
  }

  async getCampaign(campaignId: string): Promise<Campaign | undefined> {
    void campaignId;
    return notImplemented('RedisCampaignStore.getCampaign');
  }

  async transitionRun(campaignId: string, transition: RunTransition): Promise<RunState | null> {
    void campaignId;
    void transition;
    return notImplemented('RedisCampaignStore.transitionRun');
  }

  async dueScheduled(at: number, limit?: number): Promise<ReadonlyArray<string>> {
    void at;
    void limit;
    return notImplemented('RedisCampaignStore.dueScheduled');
  }

  async activeCampaigns(): Promise<ReadonlyArray<string>> {
    return notImplemented('RedisCampaignStore.activeCampaigns');
  }

  async enqueueRecipients(
    campaignId: string,
    runAttempt: number,
    pass: number,
    keys: ReadonlyArray<string>,
  ): ReturnType<CampaignStore['enqueueRecipients']> {
    void [campaignId, runAttempt, pass, keys];
    return notImplemented('RedisCampaignStore.enqueueRecipients');
  }

  async finishPass(
    campaignId: string,
    runAttempt: number,
    pass: number,
  ): ReturnType<CampaignStore['finishPass']> {
    void [campaignId, runAttempt, pass];
    return notImplemented('RedisCampaignStore.finishPass');
  }

  async claimRecipient(campaignId: string, runAttempt: number, key: string): Promise<ClaimResult> {
    void [campaignId, runAttempt, key];
    return notImplemented('RedisCampaignStore.claimRecipient');
  }

  async updateRecipient(update: RecipientUpdate): ReturnType<CampaignStore['updateRecipient']> {
    void update;
    return notImplemented('RedisCampaignStore.updateRecipient');
  }

  async applyStatus(update: StatusUpdate): ReturnType<CampaignStore['applyStatus']> {
    void update;
    return notImplemented('RedisCampaignStore.applyStatus');
  }

  async getCounters(campaignId: string): Promise<CampaignCounters | undefined> {
    void campaignId;
    return notImplemented('RedisCampaignStore.getCounters');
  }

  async listRecipients(
    campaignId: string,
    options?: ListRecipientsOptions,
  ): ReturnType<CampaignStore['listRecipients']> {
    void [campaignId, options];
    return notImplemented('RedisCampaignStore.listRecipients');
  }

  async staleClaims(
    campaignId: string,
    claimedBefore: number,
    limit?: number,
  ): Promise<ReadonlyArray<RecipientRecord>> {
    void [campaignId, claimedBefore, limit];
    return notImplemented('RedisCampaignStore.staleClaims');
  }

  async purge(campaignId: string): Promise<boolean> {
    void campaignId;
    return notImplemented('RedisCampaignStore.purge');
  }
}
