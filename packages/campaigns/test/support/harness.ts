/**
 * Everything a runner test needs in one process: the fake Graph API, a memory
 * store, a memory queue, a memory token bucket, audiences by campaign id, and a
 * runner factory wired to all of them.
 *
 * Recipient `i` is `{ to: '1555000' + i padded to 4 digits, key: 'r' + i }`.
 * Runners get `throughput: 1000` and `concurrency: 4` unless told otherwise.
 */
import type { CloudApiClientOptions } from '@mynakit/cloud-api';
import type { FakeGraphApiOptions } from '@mynakit/cloud-api/testing';
import {
  audienceFromArray,
  type CampaignInput,
  type CampaignRecipient,
  CampaignRunner,
  type CampaignRunnerOptions,
  MemoryCampaignQueue,
  MemoryCampaignStore,
  type MemoryCampaignStoreOptions,
  MemoryTokenBucket,
} from '../../src/index.js';
import { clientOptions, type FakeGraphApi, startGraph } from './fake-graph.js';

/** Options for {@link startHarness}. */
export interface HarnessOptions {
  /** Messages per second for the fake's number. Default 1000. */
  readonly throughput?: number;
  /** Runner concurrency. Default 4. */
  readonly concurrency?: number;
  /** Options for the fake Graph API. */
  readonly graph?: FakeGraphApiOptions;
  /** Options for the memory store. */
  readonly store?: MemoryCampaignStoreOptions;
}

/** Runner options a test may change; the harness supplies the rest. */
export type RunnerOverrides = Partial<CampaignRunnerOptions>;

/** The parts of a test set-up. */
export interface Harness {
  /** The fake Graph API. */
  readonly graph: FakeGraphApi;
  /** The memory store. */
  readonly store: MemoryCampaignStore;
  /** The memory queue. */
  readonly queue: MemoryCampaignQueue;
  /** The memory token bucket. */
  readonly bucket: MemoryTokenBucket;
  /** Client options for the fake's number, transport retries off. */
  readonly client: CloudApiClientOptions;
  /** Set the recipients the runner's audience resolver gives for a campaign. */
  setAudience(campaignId: string, recipients: ReadonlyArray<CampaignRecipient>): void;
  /** The recipients set for a campaign; none by default. */
  audienceOf(campaignId: string): ReadonlyArray<CampaignRecipient>;
  /** A valid campaign input on the fake's number, with an `offer` template. */
  campaign(id: string, overrides?: Partial<CampaignInput>): CampaignInput;
  /** A runner on the harness's parts. `close()` closes it. */
  createRunner(overrides?: RunnerOverrides): CampaignRunner;
  /** Close every runner, the queue and the fake. */
  close(): Promise<void>;
}

/** A recipient by phone number, with a key: what {@link recipient} gives. */
export type PhoneRow = { to: string; key: string };

/** Recipient `i`: `to` is `1555000` and `i` padded to 4 digits; the key is `r{i}`. */
export function recipient(i: number): PhoneRow {
  return { to: `1555000${String(i).padStart(4, '0')}`, key: `r${i}` };
}

/** Recipients `from` to `from + count - 1`. */
export function recipients(count: number, from = 0): PhoneRow[] {
  return Array.from({ length: count }, (_, i) => recipient(from + i));
}

/** Start a harness. Close it with `harness.close()`. */
export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const graph = await startGraph(options.graph);
  const store = new MemoryCampaignStore(options.store);
  const queue = new MemoryCampaignQueue();
  const bucket = new MemoryTokenBucket();
  const client = clientOptions(graph);
  const audiences = new Map<string, ReadonlyArray<CampaignRecipient>>();
  const runners: CampaignRunner[] = [];

  return {
    graph,
    store,
    queue,
    bucket,
    client,
    setAudience(campaignId, list) {
      audiences.set(campaignId, [...list]);
    },
    audienceOf(campaignId) {
      return audiences.get(campaignId) ?? [];
    },
    campaign(id, overrides = {}) {
      return {
        id,
        phoneNumberId: graph.phoneNumberId,
        template: { name: 'offer', language: 'en_US', body: ['Myna'] },
        audience: { list: id },
        ...overrides,
      };
    },
    createRunner(overrides = {}) {
      const runner = new CampaignRunner({
        store,
        queue,
        bucket,
        client,
        audience: (campaign) => audienceFromArray(audiences.get(campaign.id) ?? []),
        concurrency: options.concurrency ?? 4,
        rateLimit: { throughput: options.throughput ?? 1000 },
        ...overrides,
      });
      runners.push(runner);
      return runner;
    },
    async close() {
      const closed = await Promise.allSettled(runners.map((r) => r.close({ timeoutMs: 2000 })));
      await queue.close({ timeoutMs: 2000 });
      await graph.close();
      const failure = closed.find((r) => r.status === 'rejected');
      if (failure) throw (failure as PromiseRejectedResult).reason;
    },
  };
}
