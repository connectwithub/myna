/**
 * The send step end to end: send jobs on the memory queue, the memory store and
 * bucket, and the fake Graph API over HTTP. The job wrapper here does what the
 * runner's does before each send: it reads the run, fences by attempt, defers
 * while a rate-limit pause lasts, and ends the pause once it is over.
 */
import { CloudApiClient } from '@mynakit/cloud-api';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Campaign,
  type CampaignErrorEvent,
  type CampaignHooks,
  type CampaignRunnerOptions,
  classifyOutcome,
  type JobResult,
  MemoryCampaignQueue,
  MemoryCampaignStore,
  MemoryTokenBucket,
  type RecipientOutcomeEvent,
  type RunState,
  type RunStatus,
  type TokenBucket,
} from '../src/index.js';
import {
  JOB_NAMES,
  parseSendJobData,
  type RunCheck,
  resolveRunnerOptions,
  type SendJobData,
  sendJob,
} from '../src/internal/contracts.js';
import { createRateLimiter } from '../src/limits/rate-limiter.js';
import { normaliseAttempts } from '../src/queue/attempts.js';
import { createRecipientEvents } from '../src/recipient-events.js';
import { createSendStep } from '../src/sender.js';
import {
  acceptedTo,
  clientOptions,
  distinctCount,
  type FakeGraphApi,
  payloadOf,
  requestsTo,
  sentTo,
  startGraph,
} from './support/fake-graph.js';
import { type PhoneRow, recipients } from './support/harness.js';
import { waitFor } from './support/time.js';

interface DriverOptions {
  readonly numbers?: number;
  readonly throughput?: number;
  readonly tenantThroughput?: number;
  readonly concurrency?: number;
  readonly maxAttempts?: number;
  readonly maxLimitPauses?: number;
  readonly haltAfterFailures?: number;
  readonly hookTimeoutMs?: number;
  readonly hooks?: CampaignHooks;
  readonly fetch?: typeof fetch;
}

interface RunChange {
  readonly campaignId: string;
  readonly from: RunStatus;
  readonly to: RunStatus;
  readonly run: RunState;
  readonly at: number;
}

const DONE: JobResult = { kind: 'done' };
const STOP: RunCheck = { proceed: false, result: DONE };

let open: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(open.map((close) => close()));
  open = [];
});

async function startDriver(options: DriverOptions = {}) {
  const graphs = await Promise.all(
    Array.from({ length: options.numbers ?? 1 }, (_, i) =>
      startGraph({ phoneNumberId: `10000000000000${i + 1}` }),
    ),
  );
  const graph = graphs[0] as FakeGraphApi;
  const store = new MemoryCampaignStore();
  const queue = new MemoryCampaignQueue();
  // The bucket reads this clock once per take; `grants` keeps, per bucket key, the
  // clock reading of every take it granted, and `blocks` every block it was asked for.
  let lastReading = 0;
  const clock = (): number => {
    lastReading = Date.now();
    return lastReading;
  };
  const grants = new Map<string, number[]>();
  const blocks: Array<{ readonly key: string; readonly durationMs: number }> = [];
  const memoryBucket = new MemoryTokenBucket({ now: clock });
  const bucket: TokenBucket = {
    take(request) {
      const taken = memoryBucket.take(request);
      const at = lastReading;
      return taken.then((result) => {
        if (result.granted) {
          for (const { key } of request.buckets) grants.set(key, [...(grants.get(key) ?? []), at]);
        }
        return result;
      });
    },
    block(key, durationMs) {
      blocks.push({ key, durationMs });
      return memoryBucket.block(key, durationMs);
    },
  };
  const errors: CampaignErrorEvent[] = [];
  const outcomes: RecipientOutcomeEvent[] = [];
  const runChanges: RunChange[] = [];
  const requests: Array<{ at: number; to: string }> = [];
  const audiences = new Map<string, ReadonlyArray<PhoneRow>>();
  const closing = new AbortController();

  const runnerOptions: Record<string, unknown> = {
    concurrency: options.concurrency ?? 4,
    rateLimit: {
      throughput: options.throughput ?? 1000,
      ...(options.tenantThroughput === undefined
        ? {}
        : { tenantThroughput: options.tenantThroughput }),
    },
    hooks: {
      onRecipientOutcome: (event: RecipientOutcomeEvent) => void outcomes.push(event),
      onError: (event: CampaignErrorEvent) => void errors.push(event),
      ...options.hooks,
    },
  };
  for (const name of [
    'maxAttempts',
    'maxLimitPauses',
    'haltAfterFailures',
    'hookTimeoutMs',
  ] as const) {
    if (options[name] !== undefined) runnerOptions[name] = options[name];
  }
  const resolved = resolveRunnerOptions(runnerOptions as unknown as CampaignRunnerOptions);
  const report = async (event: CampaignErrorEvent) => void errors.push(event);
  const step = createSendStep({
    store,
    limiter: createRateLimiter({ bucket, rateLimit: resolved.rateLimit, report }),
    recipients: createRecipientEvents({ options: resolved }),
    runs: {
      changed: async (campaignId, from, run) =>
        void runChanges.push({ campaignId, from, to: run.status, run, at: Date.now() }),
    },
    options: resolved,
    report,
  });

  const logged: typeof fetch = (url, init) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { to?: string }) : {};
    if (body.to !== undefined) requests.push({ at: Date.now(), to: body.to });
    return (options.fetch ?? fetch)(url, init);
  };
  const clients = new Map(
    graphs.map((g) => [g.phoneNumberId, new CloudApiClient(clientOptions(g, { fetch: logged }))]),
  );

  const readRun = async (id: string): Promise<RunState> =>
    ((await store.getCampaign(id)) as Campaign).run;

  const checkRun = async (job: SendJobData): Promise<RunCheck> => {
    const run = (await store.getCampaign(job.campaignId))?.run;
    if (!run || run.runAttempt !== job.runAttempt) return STOP;
    if (run.status === 'running') return { proceed: true, run };
    if (run.status !== 'paused' || run.pauseReason !== 'rate_limit' || !run.resumeAt) return STOP;
    if (run.resumeAt > Date.now()) {
      return {
        proceed: false,
        result: { kind: 'defer', untilMs: run.resumeAt + Math.floor(Math.random() * 50) },
      };
    }
    const resumed = await store.transitionRun(job.campaignId, {
      kind: 'end-limit-pause',
      resumeAt: run.resumeAt,
      runAttempt: run.runAttempt,
    });
    if (resumed) {
      runChanges.push({
        campaignId: job.campaignId,
        from: 'paused',
        to: resumed.status,
        run: resumed,
        at: Date.now(),
      });
    }
    return checkRun(job);
  };

  await queue.process(
    async (job) => {
      const data = job.name === JOB_NAMES.send ? parseSendJobData(job.data) : undefined;
      const campaign = data && (await store.getCampaign(data.campaignId));
      if (!data || !campaign) return DONE;
      const first = await checkRun(data);
      if (!first.proceed) return first.result;
      return step.send({
        job: data,
        campaign,
        client: clients.get(campaign.phoneNumberId) as CloudApiClient,
        attempt: normaliseAttempts(job),
        signal: closing.signal,
        checkRun: () => checkRun(data),
        claim: () => store.claimRecipient(data.campaignId, data.runAttempt, data.recipientKey),
      });
    },
    { concurrency: resolved.concurrency },
  );

  /** One pass: enqueue the audience, add a send job per recipient to send, finish the pass. */
  const enqueuePass = async (id: string): Promise<void> => {
    const list = audiences.get(id) ?? [];
    const { runAttempt, pass } = await readRun(id);
    const keys = list.map((r) => r.key as string);
    const enqueued = await store.enqueueRecipients(id, runAttempt, pass, keys);
    const byKey = new Map(list.map((r) => [r.key as string, r]));
    await queue.add(
      (enqueued?.keys ?? []).map((key) =>
        sendJob(
          {
            campaignId: id,
            runAttempt,
            recipientKey: key,
            to: (byKey.get(key) as PhoneRow).to,
          },
          resolved.maxAttempts,
        ),
      ),
    );
    const finished = await store.finishPass(id, runAttempt, pass);
    if (finished?.completed) {
      const run = finished.completed;
      runChanges.push({ campaignId: id, from: 'running', to: run.status, run, at: Date.now() });
    }
  };

  const driver = {
    graph,
    graphs,
    store,
    queue,
    errors,
    outcomes,
    runChanges,
    requests,
    blocks,
    /** The bucket clock's reading at every take granted from `key`. */
    grantTimes(key: string): number[] {
      return [...(grants.get(key) ?? [])];
    },
    readRun,
    async start(
      id: string,
      list: ReadonlyArray<PhoneRow>,
      extra: { phoneNumberId?: string; tenantId?: string } = {},
    ): Promise<void> {
      audiences.set(id, list);
      await store.createCampaign({
        id,
        phoneNumberId: extra.phoneNumberId ?? graph.phoneNumberId,
        ...(extra.tenantId === undefined ? {} : { tenantId: extra.tenantId }),
        template: { name: 'offer', language: 'en_US', body: ['Myna'] },
        audience: null,
      });
      const run = (await store.transitionRun(id, { kind: 'start' })) as RunState;
      runChanges.push({ campaignId: id, from: 'scheduled', to: run.status, run, at: Date.now() });
      await enqueuePass(id);
    },
    async resume(id: string): Promise<void> {
      const from = (await readRun(id)).status;
      const run = (await store.transitionRun(id, { kind: 'resume' })) as RunState;
      runChanges.push({ campaignId: id, from, to: run.status, run, at: Date.now() });
      await enqueuePass(id);
    },
    async waitForStatus(id: string, status: RunStatus, timeoutMs = 10_000): Promise<void> {
      await waitFor(async () => (await readRun(id)).status === status, {
        timeoutMs,
        message: `${id} to be ${status}`,
      });
    },
    /** Open the client connections before a timing test, then forget the requests. */
    async warmUp(): Promise<void> {
      await Promise.all(
        [...clients.values()].flatMap((client) =>
          [1, 2, 3, 4].map((i) =>
            client.messages.sendTemplate({
              to: `1999000000${i}`,
              name: 'offer',
              language: 'en_US',
            }),
          ),
        ),
      );
      for (const g of graphs) g.reset();
      requests.length = 0;
    },
    statuses(id = 'c1'): RunStatus[] {
      return runChanges.filter((c) => c.campaignId === id).map((c) => c.to);
    },
    async counters(id = 'c1') {
      return (await store.getCampaign(id))?.counters;
    },
    async recordOf(id: string, key: string) {
      return (await store.listRecipients(id, { limit: 1000 })).recipients.find(
        (r) => r.key === key,
      );
    },
  };
  open.push(async () => {
    closing.abort();
    await queue.close({ timeoutMs: 2000 });
    await Promise.all(graphs.map((g) => g.close()));
  });
  return driver;
}

/** The most entries of `times` inside any window of `windowMs`. */
function busiestWindow(times: ReadonlyArray<number>, windowMs = 1000): number {
  const sorted = [...times].sort((a, b) => a - b);
  let best = 0;
  let start = 0;
  for (let end = 0; end < sorted.length; end += 1) {
    while ((sorted[end] as number) - (sorted[start] as number) >= windowMs) start += 1;
    best = Math.max(best, end - start + 1);
  }
  return best;
}

const acceptedTimes = (graph: FakeGraphApi): number[] =>
  graph.accepted.map((m) => m.acceptedAt.getTime());

const metaFailure = (code: number, status = 400, retryAfterSeconds?: number) =>
  ({
    kind: 'meta-error',
    status,
    code,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  }) as const;

describe('pacing', () => {
  // The bucket is exact under its own clock, so the grants are checked by that clock:
  // no window of one second grants more than capacity + refill, the throughput. The
  // fake's clock sees the same pacing, give or take the sends that were in flight
  // (at most one per worker slot) when a window opened.
  const CONCURRENCY = 4;

  it('keeps every one-second window of grants at or under the throughput', async () => {
    const d = await startDriver({ throughput: 100, concurrency: CONCURRENCY });
    await d.warmUp();
    const started = Date.now();
    await d.start('c1', recipients(300));
    await d.waitForStatus('c1', 'completed');
    expect(Date.now() - started).toBeGreaterThanOrEqual(2800);
    expect(d.graph.accepted).toHaveLength(300);

    const grants = d.grantTimes(`number:${d.graph.phoneNumberId}`);
    expect(grants).toHaveLength(300);
    // Capacity 10, then 90 per second: the last of 300 grants comes at least 290 / 90 s
    // after the first.
    expect((grants.at(-1) as number) - (grants[0] as number)).toBeGreaterThanOrEqual(3200);
    expect(busiestWindow(grants)).toBeLessThanOrEqual(100);
    expect(busiestWindow(acceptedTimes(d.graph))).toBeLessThanOrEqual(100 + CONCURRENCY);
  }, 15_000);

  it('keeps the numbers of one tenant within the tenant throughput together', async () => {
    const d = await startDriver({
      numbers: 2,
      throughput: 100,
      tenantThroughput: 50,
      concurrency: CONCURRENCY,
    });
    await d.warmUp();
    const [first, second] = d.graphs as [FakeGraphApi, FakeGraphApi];
    const started = Date.now();
    await Promise.all([
      d.start('c1', recipients(60), { phoneNumberId: first.phoneNumberId, tenantId: 'acme' }),
      d.start('c2', recipients(60, 100), { phoneNumberId: second.phoneNumberId, tenantId: 'acme' }),
    ]);
    await d.waitForStatus('c1', 'completed');
    await d.waitForStatus('c2', 'completed');
    expect(Date.now() - started).toBeGreaterThanOrEqual(2400);

    const grants = d.grantTimes('tenant:acme');
    expect(grants).toHaveLength(120);
    expect(busiestWindow(grants)).toBeLessThanOrEqual(50);
    const times = [...acceptedTimes(first), ...acceptedTimes(second)];
    expect(times).toHaveLength(120);
    expect(busiestWindow(times)).toBeLessThanOrEqual(50 + CONCURRENCY);
  }, 15_000);
});

describe('rate-limit pauses', () => {
  it.each([5, 1])(
    'pauses the run for Retry-After on a 130429 and then sends every recipient once (maxAttempts %i)',
    async (maxAttempts) => {
      const d = await startDriver({ maxAttempts });
      const list = recipients(1000);
      const fifth = list[4] as PhoneRow;
      d.graph.failNext(metaFailure(130_429, 429, 2), { when: sentTo(fifth.to) });
      await d.start('c1', list);
      await d.waitForStatus('c1', 'completed', 15_000);

      expect(d.statuses()).toEqual(['running', 'paused', 'running', 'completed']);
      // Requests in flight when the pause begins can be accepted well after it
      // on a busy machine, so check when requests start, not when they are
      // accepted. The run resumes at its own resumeAt.
      const paused = d.runChanges.find((c) => c.to === 'paused') as RunChange;
      const resumeAt = paused.run.resumeAt as number;
      expect(resumeAt).toBeGreaterThan(paused.at + 100);
      const during = d.requests.filter((r) => r.at >= paused.at + 100 && r.at < resumeAt);
      expect(during).toEqual([]);
      expect(requestsTo(d.graph, fifth.to)).toHaveLength(2);
      expect(acceptedTo(d.graph).filter((to) => to === fifth.to)).toHaveLength(1);
      expect(d.graph.accepted).toHaveLength(1000);
      expect(distinctCount(acceptedTo(d.graph))).toBe(1000);
      expect(await d.counters()).toMatchObject({ queued: 1000, sent: 1000 });
    },
    20_000,
  );

  it('pauses longer each time without Retry-After, then halts at maxLimitPauses', async () => {
    // One send at a time, so each 130429 meets the run as the previous pause left it.
    const d = await startDriver({ maxLimitPauses: 3, concurrency: 1 });
    d.graph.failNext(metaFailure(130_429, 429), { times: 10_000 });
    await d.start('c1', recipients(50));
    await d.waitForStatus('c1', 'halted', 15_000);

    // The bucket is blocked for 1 s, then twice as long after each pause in a row.
    expect(d.blocks).toEqual([
      { key: `number:${d.graph.phoneNumberId}`, durationMs: 1000 },
      { key: `number:${d.graph.phoneNumberId}`, durationMs: 2000 },
      { key: `number:${d.graph.phoneNumberId}`, durationMs: 4000 },
    ]);
    const paused = d.runChanges.filter((c) => c.to === 'paused');
    expect(paused.map((c) => c.run.limitPauses)).toEqual([1, 2, 3]);
    // Each pause is waited out before the next request, which brings the next pause.
    for (let i = 1; i < paused.length; i += 1) {
      expect((paused[i] as RunChange).at).toBeGreaterThanOrEqual(
        (paused[i - 1] as RunChange).run.resumeAt as number,
      );
    }
    expect(d.requests).toHaveLength(3);
    expect(await d.readRun('c1')).toMatchObject({
      status: 'halted',
      haltReason: { kind: 'rate_limited' },
    });
    const states = (await d.store.listRecipients('c1', { limit: 100 })).recipients.map(
      (r) => r.state,
    );
    expect(new Set(states)).toEqual(new Set(['queued', 'retrying']));
    expect(d.graph.accepted).toHaveLength(0);
  }, 20_000);

  it('starts the pauses over at 1 s once Meta accepts a send between them', async () => {
    let rearmed = false;
    let graph: FakeGraphApi | undefined;
    const d = await startDriver({
      concurrency: 1,
      hooks: {
        onRecipientOutcome: (event) => {
          if (event.state !== 'sent' || rearmed) return;
          rearmed = true;
          graph?.failNext(metaFailure(130_429, 429));
        },
      },
    });
    graph = d.graph;
    d.graph.failNext(metaFailure(130_429, 429));
    await d.start('c1', recipients(5));
    await d.waitForStatus('c1', 'completed', 15_000);

    expect(d.blocks.map((b) => b.durationMs)).toEqual([1000, 1000]);
    const paused = d.runChanges.filter((c) => c.to === 'paused');
    expect(paused.map((c) => c.run.limitPauses)).toEqual([1, 1]);
    expect(d.graph.accepted).toHaveLength(5);
    expect(d.statuses()).toEqual([
      'running',
      'paused',
      'running',
      'paused',
      'running',
      'completed',
    ]);
  }, 15_000);
});

describe('the pair limit', () => {
  it('retries only the recipient after 4^k seconds while the others keep going', async () => {
    const d = await startDriver({ throughput: 10 });
    const list = recipients(20);
    const x = list[0] as PhoneRow;
    d.graph.failNext(metaFailure(131_056), { when: sentTo(x.to), times: 2 });
    await d.start('c1', list);
    await d.waitForStatus('c1', 'completed', 15_000);

    const times = d.requests.filter((r) => r.to === x.to).map((r) => r.at);
    expect(times).toHaveLength(3);
    const [first, second, third] = times as [number, number, number];
    expect(second - first).toBeGreaterThanOrEqual(1000);
    expect(third - second).toBeGreaterThanOrEqual(4000);
    expect(d.statuses()).toEqual(['running', 'completed']);
    const others = d.graph.accepted.filter((m) => {
      const at = m.acceptedAt.getTime();
      return (m.payload as { to?: string }).to !== x.to && at > first && at < second;
    });
    expect(others.length).toBeGreaterThan(10);
    expect(acceptedTo(d.graph).filter((to) => to === x.to)).toHaveLength(1);
    expect(d.graph.accepted).toHaveLength(20);
  }, 20_000);
});

describe('failures', () => {
  it('fails only the recipients Meta refuses, after one request each, and completes', async () => {
    const d = await startDriver();
    const list = recipients(30);
    const refused = new Map([
      [list[3] as PhoneRow, 131_047],
      [list[7] as PhoneRow, 131_026],
      [list[11] as PhoneRow, 131_049],
    ]);
    for (const [r, code] of refused) d.graph.failNext(metaFailure(code), { when: sentTo(r.to) });
    await d.start('c1', list);
    await d.waitForStatus('c1', 'completed');

    for (const [r, code] of refused) {
      expect(requestsTo(d.graph, r.to)).toHaveLength(1);
      expect(await d.recordOf('c1', r.key as string)).toMatchObject({
        state: 'failed',
        reason: 'rejected',
        error: { code, category: 'recipient' },
      });
    }
    expect(d.graph.accepted).toHaveLength(27);
    expect(await d.counters()).toMatchObject({ queued: 30, sent: 27, failed: 3 });
    expect(d.statuses()).toEqual(['running', 'completed']);
  });

  it.each([
    [132_015, 400, 'template'],
    [190, 401, 'auth'],
  ])(
    'halts the run on %i, keeps the recipient for a resume, and sends the rest once after it',
    async (code, status, category) => {
      const d = await startDriver();
      const list = recipients(1000);
      const fifth = list[4] as PhoneRow;
      d.graph.failNext(metaFailure(code, status), { when: sentTo(fifth.to) });
      await d.start('c1', list);
      await d.waitForStatus('c1', 'halted');
      await d.queue.idle();

      const halt = d.runChanges.find((c) => c.to === 'halted') as RunChange;
      expect(halt.run.haltReason).toMatchObject({ kind: 'error', code, category });
      // In-flight requests can be accepted late on a busy machine, so check
      // when requests start, not when they are accepted.
      expect(d.requests.filter((r) => r.at > halt.at + 200)).toEqual([]);
      expect(await d.recordOf('c1', fifth.key as string)).toMatchObject({ state: 'retrying' });
      const before = d.graph.accepted.length;
      expect(before).toBeLessThan(1000);

      await d.resume('c1');
      await d.waitForStatus('c1', 'completed', 15_000);
      expect(d.graph.accepted).toHaveLength(1000);
      expect(distinctCount(acceptedTo(d.graph))).toBe(1000);
      expect(requestsTo(d.graph, fifth.to)).toHaveLength(2);
      expect(await d.counters()).toMatchObject({ queued: 1000, sent: 1000 });
    },
    20_000,
  );

  it.each([
    ['a dropped connection', { kind: 'drop-connection' } as const],
    ['a gateway page', { kind: 'gateway-error', status: 502 } as const],
  ])(
    'records the recipient unknown after one request on %s and never resends it',
    async (_name, failure) => {
      const d = await startDriver();
      const list = recipients(20);
      const x = list[3] as PhoneRow;
      d.graph.failNext(failure, { when: sentTo(x.to) });
      await d.start('c1', list);
      await d.waitForStatus('c1', 'completed');
      await d.queue.idle();

      expect(requestsTo(d.graph, x.to)).toHaveLength(1);
      expect(await d.recordOf('c1', x.key as string)).toMatchObject({
        state: 'unknown',
        reason: 'delivery_unknown',
      });
      expect(await d.counters()).toMatchObject({ queued: 20, sent: 19, unknown: 1 });

      const [request] = requestsTo(d.graph, x.to);
      const callbackData = payloadOf(request ?? { body: {} }).biz_opaque_callback_data;
      await d.store.applyStatus({
        messageId: 'wamid.x',
        status: 'sent',
        timestamp: '1790000000',
        ...(callbackData === undefined ? {} : { callbackData }),
      });
      expect(await d.recordOf('c1', x.key as string)).toMatchObject({
        state: 'sent',
        messageId: 'wamid.x',
      });
      expect(await d.counters()).toMatchObject({ sent: 20, unknown: 0 });
    },
  );

  it('retries a transient error after the backoff with one request per attempt', async () => {
    const d = await startDriver({ maxAttempts: 3 });
    const list = recipients(10);
    const x = list[2] as PhoneRow;
    d.graph.failNext(metaFailure(131_000, 500), { when: sentTo(x.to) });
    await d.start('c1', list);
    await d.waitForStatus('c1', 'completed');

    const times = d.requests.filter((r) => r.to === x.to).map((r) => r.at);
    expect(times).toHaveLength(2);
    expect((times[1] as number) - (times[0] as number)).toBeGreaterThanOrEqual(1000);
    expect(requestsTo(d.graph, x.to)).toHaveLength(2);
    expect(acceptedTo(d.graph).filter((to) => to === x.to)).toHaveLength(1);
  }, 10_000);

  it('records retries_exhausted when every attempt gets a transient error', async () => {
    const d = await startDriver({ maxAttempts: 2 });
    const list = recipients(5);
    const x = list[1] as PhoneRow;
    d.graph.failNext(metaFailure(131_000, 500), { when: sentTo(x.to), times: 5 });
    await d.start('c1', list);
    await d.waitForStatus('c1', 'completed');
    expect(requestsTo(d.graph, x.to)).toHaveLength(2);
    expect(await d.recordOf('c1', x.key as string)).toMatchObject({
      state: 'failed',
      reason: 'retries_exhausted',
    });
  }, 10_000);
});

describe('the repeated-failure breaker', () => {
  it('halts the run after haltAfterFailures template failures in a row', async () => {
    const d = await startDriver({ haltAfterFailures: 5 });
    d.graph.failNext(metaFailure(132_012), { times: 10_000 });
    await d.start('c1', recipients(50));
    await d.waitForStatus('c1', 'halted');
    await d.queue.idle();

    expect(await d.readRun('c1')).toMatchObject({ haltReason: { kind: 'repeated_failures' } });
    const failed = (await d.counters())?.failed ?? 0;
    expect(failed).toBeGreaterThanOrEqual(5);
    expect(failed).toBeLessThanOrEqual(5 + 3);
    expect(d.graph.requests.length).toBe(failed);
  });

  it('never halts on recipient failures, however many in a row', async () => {
    const d = await startDriver({ haltAfterFailures: 5 });
    d.graph.failNext(metaFailure(131_026), { times: 10_000 });
    await d.start('c1', recipients(50));
    await d.waitForStatus('c1', 'completed');
    expect(d.statuses()).toEqual(['running', 'completed']);
    expect(await d.counters()).toMatchObject({ queued: 50, failed: 50 });
  });
});

describe('outcomes and hooks', () => {
  it("passes Meta's held_for_quality_assessment on in the outcome, and halts on its later 132015", async () => {
    const list = recipients(5);
    const x = list[2] as PhoneRow;
    const d = await startDriver({
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as { to?: string }) : {};
        if (body.to !== x.to) return response;
        const answer = (await response.json()) as { messages: Array<Record<string, unknown>> };
        answer.messages[0] = {
          ...answer.messages[0],
          message_status: 'held_for_quality_assessment',
        };
        return new Response(JSON.stringify(answer), {
          status: response.status,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await d.start('c1', list);
    await d.waitForStatus('c1', 'completed');

    const held = d.outcomes.find((o) => o.recipientKey === x.key);
    expect(held).toMatchObject({ state: 'sent', messageStatus: 'held_for_quality_assessment' });
    const status = {
      messageId: held?.messageId as string,
      status: 'failed',
      timestamp: '1790000000',
      errors: [{ code: 132_015, title: 'Template paused' }],
    };
    expect(await d.store.applyStatus(status)).toMatchObject({
      outcome: 'applied',
      state: 'failed',
    });
    expect(classifyOutcome(status.errors[0]).action).toBe('halt-run');
  });

  it('completes the run when every recipient hook throws or never settles', async () => {
    const d = await startDriver({
      hookTimeoutMs: 100,
      hooks: {
        onRecipientOutcome: () => {
          throw new Error('outcome hook broke');
        },
        settle: () => new Promise<void>(() => {}),
      },
    });
    const list = recipients(6);
    d.graph.failNext(metaFailure(131_026), { when: sentTo((list[0] as PhoneRow).to) });
    await d.start('c1', list);
    await d.waitForStatus('c1', 'completed');
    await d.queue.idle();
    expect(await d.counters()).toMatchObject({ sent: 5, failed: 1 });
    const failures = d.errors.filter((e) => e.source === 'hook');
    expect(failures.filter((e) => e.hook === 'onRecipientOutcome')).toHaveLength(6);
    expect(failures.filter((e) => e.hook === 'settle')).toHaveLength(1);
  });
});
