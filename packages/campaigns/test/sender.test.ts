import { inspect } from 'node:util';
import { CloudApiClient } from '@mynakit/cloud-api';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Campaign,
  type CampaignErrorEvent,
  type CampaignRunnerOptions,
  MemoryCampaignStore,
  MemoryTokenBucket,
  type RecipientRecord,
  type RunState,
  type TakeResult,
} from '../src/index.js';
import {
  type RateLimiter,
  type RecipientChangeEvent,
  type RunCheck,
  resolveRunnerOptions,
  type SendJobData,
  type SendStepInput,
} from '../src/internal/contracts.js';
import { createRateLimiter } from '../src/limits/rate-limiter.js';
import type { AttemptCounts } from '../src/queue/attempts.js';
import { createSendStep, limitPauseMs, pairLimitDelayMs, retryDelayMs } from '../src/sender.js';
import type { CampaignStore } from '../src/store/store.js';
import {
  clientOptions,
  type FakeGraphApi,
  payloadOf,
  requestsTo,
  sentTo,
  startGraph,
} from './support/fake-graph.js';
import { recipient } from './support/harness.js';

/** The key and phone number of recipient `i`. */
const keyOf = (i: number) => recipient(i).key as string;
const toOf = (i: number) => recipient(i).to;

interface SetUpOptions {
  readonly runner?: Partial<CampaignRunnerOptions>;
  readonly recipients?: number;
  readonly template?: Campaign['template'];
  readonly limiter?: RateLimiter;
  readonly store?: (store: MemoryCampaignStore) => CampaignStore;
  readonly fetch?: typeof fetch;
}

interface InputOptions {
  readonly attempt?: AttemptCounts;
  readonly check?: () => Promise<RunCheck>;
  readonly signal?: AbortSignal;
  readonly job?: Partial<SendJobData>;
}

/** A limiter that grants every take and ignores blocks, for tests that pace nothing. */
const openLimiter: RateLimiter = {
  take: async () => ({ granted: true, waitMs: 0, degraded: false }),
  block: async () => {},
};

describe('the send step', () => {
  let graph: FakeGraphApi;

  beforeAll(async () => {
    graph = await startGraph();
  });
  afterAll(() => graph.close());
  beforeEach(() => graph.reset());

  async function setUp(options: SetUpOptions = {}) {
    const memory = new MemoryCampaignStore();
    const store = options.store ? options.store(memory) : memory;
    await memory.createCampaign({
      id: 'c1',
      phoneNumberId: graph.phoneNumberId,
      template: options.template ?? { name: 'offer', language: 'en_US', body: ['Myna'] },
      audience: null,
    });
    await memory.transitionRun('c1', { kind: 'start' });
    const keys = Array.from({ length: options.recipients ?? 10 }, (_, i) => keyOf(i));
    await memory.enqueueRecipients('c1', 1, 1, keys);

    const changes: RecipientChangeEvent[] = [];
    const runChanges: Array<{ from: string; run: RunState }> = [];
    const reports: CampaignErrorEvent[] = [];
    const report = async (event: CampaignErrorEvent) => void reports.push(event);
    const bucket = new MemoryTokenBucket();
    const options_ = resolveRunnerOptions({
      ...(options.runner ?? {}),
      rateLimit: { throughput: 1000 },
    } as CampaignRunnerOptions);
    const limiter =
      options.limiter ?? createRateLimiter({ bucket, rateLimit: options_.rateLimit, report });
    const step = createSendStep({
      store,
      limiter,
      recipients: { changed: async (event) => void changes.push(event), reserve: async () => true },
      runs: { changed: async (_id, from, run) => void runChanges.push({ from, run }) },
      options: options_,
      report,
    });
    const client = new CloudApiClient(
      clientOptions(graph, options.fetch ? { fetch: options.fetch } : {}),
    );

    const readRun = async (): Promise<RunState> =>
      ((await memory.getCampaign('c1')) as Campaign).run;
    const check = async (): Promise<RunCheck> => {
      const run = await readRun();
      return run.status === 'running'
        ? { proceed: true, run }
        : { proceed: false, result: { kind: 'done' } };
    };
    const input = async (i: number, extra: InputOptions = {}): Promise<SendStepInput> => ({
      job: { campaignId: 'c1', runAttempt: 1, recipientKey: keyOf(i), to: toOf(i), ...extra.job },
      campaign: (await memory.getCampaign('c1')) as Campaign,
      client,
      attempt: extra.attempt ?? { attemptsMade: 0, attempts: 5 },
      signal: extra.signal ?? new AbortController().signal,
      checkRun: extra.check ?? check,
      claim: () => memory.claimRecipient('c1', 1, keyOf(i)),
    });
    const send = async (i: number, extra: InputOptions = {}) => step.send(await input(i, extra));
    const record = async (i: number): Promise<RecipientRecord | undefined> =>
      (await memory.listRecipients('c1', { limit: 1000 })).recipients.find(
        (r) => r.key === keyOf(i),
      );
    return {
      store: memory,
      bucket,
      limiter,
      step,
      changes,
      runChanges,
      reports,
      send,
      input,
      record,
      readRun,
    };
  }

  const metaFailure = (code: number, status = 400, retryAfterSeconds?: number) =>
    ({
      kind: 'meta-error',
      status,
      code,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    }) as const;

  it('takes a token, then reads the run, then claims, then sends', async () => {
    const order: string[] = [];
    const s = await setUp({
      limiter: {
        take: async () => {
          order.push('take');
          return { granted: true, waitMs: 0, degraded: false };
        },
        block: async () => {},
      },
      fetch: (url, init) => {
        order.push('request');
        return fetch(url, init);
      },
    });
    const base = await s.input(0);
    await s.step.send({
      ...base,
      checkRun: async () => {
        order.push('check');
        return base.checkRun();
      },
      claim: async () => {
        order.push('claim');
        return base.claim();
      },
    });
    expect(order).toEqual(['take', 'check', 'claim', 'request']);
  });

  it("records sent with the message id, the callback data and Meta's message status", async () => {
    const held: typeof fetch = async (url, init) => {
      const response = await fetch(url, init);
      const body = (await response.json()) as { messages: Array<Record<string, unknown>> };
      body.messages[0] = { ...body.messages[0], message_status: 'held_for_quality_assessment' };
      return new Response(JSON.stringify(body), {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    };
    const s = await setUp({ fetch: held });
    expect(await s.send(0)).toEqual({ kind: 'done' });
    const sent = graph.accepted[0];
    expect(sent && payloadOf(sent).biz_opaque_callback_data).toBe('mc1|c1|1|r0');
    expect(await s.record(0)).toMatchObject({
      state: 'sent',
      messageId: sent?.id,
      messageStatus: 'held_for_quality_assessment',
    });
    expect(s.changes).toMatchObject([
      {
        previous: 'sending',
        source: 'send',
        record: { state: 'sent', messageStatus: 'held_for_quality_assessment' },
      },
    ]);
  });

  it('sleeps in the worker slot for a short token wait', async () => {
    const answers: TakeResult[] = [{ granted: false, waitMs: 120, degraded: false }];
    const take = vi.fn(
      async () => answers.shift() ?? { granted: true, waitMs: 0, degraded: false },
    );
    const s = await setUp({ limiter: { take, block: async () => {} } });
    const started = Date.now();
    expect(await s.send(0)).toEqual({ kind: 'done' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(115);
    expect(take).toHaveBeenCalledTimes(2);
    expect(graph.accepted).toHaveLength(1);
  });

  it('defers the job on a long token wait, before reading the run or claiming', async () => {
    const s = await setUp({
      limiter: {
        take: async () => ({ granted: false, waitMs: 5000, degraded: false }),
        block: async () => {},
      },
    });
    const check = vi.fn(async (): Promise<RunCheck> => ({ proceed: true, run: await s.readRun() }));
    const before = Date.now();
    const result = await s.send(0, { check });
    expect(result.kind).toBe('defer');
    expect(result.kind === 'defer' && result.untilMs).toBeGreaterThanOrEqual(before + 5000);
    expect(check).not.toHaveBeenCalled();
    expect(await s.record(0)).toMatchObject({ state: 'queued' });
  });

  it('defers instead of waiting for a token when the runner is closing', async () => {
    const take = vi.fn(async () => ({ granted: false, waitMs: 200, degraded: false }));
    const s = await setUp({ limiter: { take, block: async () => {} } });
    const closed = new AbortController();
    closed.abort();
    expect((await s.send(0, { signal: closed.signal })).kind).toBe('defer');
    expect(take).not.toHaveBeenCalled();

    const closing = new AbortController();
    const sending = s.send(1, { signal: closing.signal });
    setTimeout(() => closing.abort(), 20);
    const started = Date.now();
    expect((await sending).kind).toBe('defer');
    expect(Date.now() - started).toBeLessThan(150);
    expect(graph.requests).toHaveLength(0);
  });

  it("stops with the run check's result, before claiming", async () => {
    const s = await setUp();
    const result = { kind: 'defer', untilMs: 123 } as const;
    expect(await s.send(0, { check: async () => ({ proceed: false, result }) })).toBe(result);
    expect(await s.record(0)).toMatchObject({ state: 'queued' });
    expect(graph.requests).toHaveLength(0);
  });

  it('does nothing for a recipient that is missing or already done', async () => {
    const s = await setUp({ recipients: 1 });
    await s.send(0);
    expect(await s.send(0)).toEqual({ kind: 'done' });
    expect(await s.send(5)).toEqual({ kind: 'done' });
    expect(graph.requests).toHaveLength(1);
  });

  it('records unknown without a request when it finds the recipient already sending', async () => {
    const s = await setUp();
    await s.store.claimRecipient('c1', 1, keyOf(0));
    expect(await s.send(0)).toEqual({ kind: 'done' });
    expect(graph.requests).toHaveLength(0);
    expect(await s.record(0)).toMatchObject({ state: 'unknown', reason: 'found_sending' });
  });

  it('fails the recipient without a request when its values do not fit the template', async () => {
    const s = await setUp({
      template: {
        name: 'offer',
        language: 'en_US',
        components: [{ type: 'body', parameters: [] }],
      },
    });
    expect(await s.send(0, { job: { body: ['Ada'] } })).toEqual({ kind: 'done' });
    expect(graph.requests).toHaveLength(0);
    expect(await s.record(0)).toMatchObject({ state: 'failed', reason: 'invalid_values' });
    expect((await s.readRun()).failureStreak).toBe(1);
    expect(s.changes[0]?.decision).toEqual({ action: 'fail-recipient', breaker: true });
  });

  it('retries a transient error after a backoff, and keeps the error', async () => {
    const s = await setUp();
    graph.failNext(metaFailure(131_000, 500), { when: sentTo(toOf(0)) });
    const result = await s.send(0);
    expect(result.kind).toBe('retry');
    const delayMs = result.kind === 'retry' ? result.delayMs : 0;
    expect(delayMs).toBeGreaterThanOrEqual(1000);
    expect(delayMs).toBeLessThanOrEqual(2000);
    expect(await s.record(0)).toMatchObject({
      state: 'retrying',
      error: { code: 131_000, category: 'transient', message: '(#131000) Simulated error' },
    });
    expect(s.changes[0]).toMatchObject({
      previous: 'sending',
      record: { state: 'retrying' },
      decision: { action: 'retry', code: 131_000 },
    });
  });

  it('waits at least as long as Retry-After asks', async () => {
    const s = await setUp();
    graph.failNext(metaFailure(131_000, 503, 7), { when: sentTo(toOf(0)) });
    const result = await s.send(0);
    expect(result.kind === 'retry' && result.delayMs).toBeGreaterThanOrEqual(7000);
  });

  it('records retries_exhausted when a retryable error hits the final attempt', async () => {
    const s = await setUp();
    graph.failNext(metaFailure(131_000, 500), { when: sentTo(toOf(0)) });
    expect(await s.send(0, { attempt: { attemptsMade: 2, attempts: 3 } })).toEqual({
      kind: 'done',
    });
    expect(await s.record(0)).toMatchObject({
      state: 'failed',
      reason: 'retries_exhausted',
      error: { code: 131_000 },
    });
    expect((await s.readRun()).failureStreak).toBe(0);
  });

  it('waits 4^k seconds after the k-th earlier pair-limit error of a recipient', async () => {
    const s = await setUp();
    const delays: number[] = [];
    for (const i of [0, 1, 2]) {
      graph.failNext(metaFailure(131_056), { when: sentTo(toOf(i)) });
      const result = await s.send(i, { attempt: { attemptsMade: i, attempts: 5 } });
      delays.push(result.kind === 'retry' ? result.delayMs : -1);
    }
    expect(delays).toEqual([1000, 4000, 16_000]);
    expect((await s.readRun()).status).toBe('running');
  });

  it('fails a recipient Meta refuses, without counting it toward the breaker', async () => {
    const s = await setUp({ runner: { haltAfterFailures: 1 } });
    graph.failNext(metaFailure(131_026), { when: sentTo(toOf(0)) });
    expect(await s.send(0)).toEqual({ kind: 'done' });
    expect(await s.record(0)).toMatchObject({
      state: 'failed',
      reason: 'rejected',
      error: { code: 131_026, category: 'recipient', message: '(#131026) Simulated error' },
    });
    const run = await s.readRun();
    expect(run).toMatchObject({ status: 'running', failureStreak: 0 });
  });

  it('halts the run after haltAfterFailures template failures in a row', async () => {
    const s = await setUp({ runner: { haltAfterFailures: 3 } });
    graph.failNext(metaFailure(132_012), { times: 3 });
    await s.send(0);
    await s.send(1);
    expect((await s.readRun()).status).toBe('running');
    await s.send(2);
    expect(await s.readRun()).toMatchObject({
      status: 'halted',
      haltReason: { kind: 'repeated_failures' },
    });
    expect(s.runChanges).toMatchObject([{ from: 'running', run: { status: 'halted' } }]);
  });

  it('starts the failure streak again after an accepted send', async () => {
    const s = await setUp({ runner: { haltAfterFailures: 2 } });
    graph.failNext(metaFailure(132_012), { when: sentTo(toOf(0)) });
    graph.failNext(metaFailure(132_012), { when: sentTo(toOf(2)) });
    for (const i of [0, 1, 2]) await s.send(i);
    expect(await s.readRun()).toMatchObject({ status: 'running', failureStreak: 1 });
  });

  it('halts the run on a paused template and puts the recipient back to retrying', async () => {
    const s = await setUp();
    graph.failNext(metaFailure(132_015), { when: sentTo(toOf(0)) });
    expect(await s.send(0)).toEqual({ kind: 'done' });
    expect(await s.record(0)).toMatchObject({ state: 'retrying', error: { code: 132_015 } });
    expect(await s.readRun()).toMatchObject({
      status: 'halted',
      haltReason: {
        kind: 'error',
        code: 132_015,
        category: 'template',
        message: '(#132015) Simulated error',
      },
    });
    expect(s.runChanges).toMatchObject([{ from: 'running', run: { status: 'halted' } }]);
  });

  it('halts the run on an auth error', async () => {
    const s = await setUp();
    graph.failNext(metaFailure(190, 401), { when: sentTo(toOf(0)) });
    await s.send(0);
    expect(await s.readRun()).toMatchObject({
      status: 'halted',
      haltReason: { kind: 'error', code: 190, category: 'auth' },
    });
    expect(await s.record(0)).toMatchObject({ state: 'retrying' });
  });

  it('pauses the run and blocks the bucket for Retry-After on a 130429', async () => {
    const s = await setUp();
    graph.failNext(metaFailure(130_429, 429, 2), { when: sentTo(toOf(0)) });
    const before = Date.now();
    const result = await s.send(0);
    const run = await s.readRun();
    expect(run).toMatchObject({ status: 'paused', pauseReason: 'rate_limit', limitPauses: 1 });
    expect(run.resumeAt).toBeGreaterThanOrEqual(before + 2000);
    expect(run.resumeAt).toBeLessThanOrEqual(Date.now() + 2000);
    expect(result.kind).toBe('defer');
    expect(result.kind === 'defer' && result.untilMs).toBeGreaterThanOrEqual(
      run.resumeAt as number,
    );
    expect(await s.record(0)).toMatchObject({ state: 'retrying', error: { code: 130_429 } });
    const take = await s.limiter.take({ phoneNumberId: graph.phoneNumberId });
    expect(take.granted).toBe(false);
    expect(take.waitMs).toBeGreaterThan(1900);
    expect(s.runChanges).toMatchObject([{ from: 'running', run: { status: 'paused' } }]);
  });

  it('doubles the pause with each pause in a row when Meta sends no Retry-After', async () => {
    const s = await setUp({ limiter: openLimiter });
    // resumeAt and pausedAt come from two clock reads, so measure the pause
    // from timestamps taken around the send instead.
    const fromBefore: number[] = [];
    const fromAfter: number[] = [];
    for (const i of [0, 1, 2]) {
      graph.failNext(metaFailure(130_429, 429), { when: sentTo(toOf(i)) });
      const before = Date.now();
      await s.send(i, { check: async () => ({ proceed: true, run: await s.readRun() }) });
      const after = Date.now();
      const run = await s.readRun();
      fromBefore.push((run.resumeAt as number) - before);
      fromAfter.push((run.resumeAt as number) - after);
      await s.store.transitionRun('c1', {
        kind: 'end-limit-pause',
        resumeAt: run.resumeAt as number,
      });
    }
    expect(fromBefore[0]).toBeGreaterThanOrEqual(1000);
    expect(fromAfter[0]).toBeLessThan(1100);
    expect(fromBefore[1]).toBeGreaterThanOrEqual(2000);
    expect(fromBefore[2]).toBeGreaterThanOrEqual(4000);
  });

  it('halts the run when its pauses in a row reach maxLimitPauses', async () => {
    const s = await setUp({ runner: { maxLimitPauses: 2 }, limiter: openLimiter });
    graph.failNext(metaFailure(130_429, 429), { times: 2 });
    await s.send(0);
    const first = await s.readRun();
    await s.store.transitionRun('c1', {
      kind: 'end-limit-pause',
      resumeAt: first.resumeAt as number,
    });
    expect(await s.send(1)).toEqual({ kind: 'done' });
    expect(await s.readRun()).toMatchObject({
      status: 'halted',
      limitPauses: 2,
      haltReason: { kind: 'rate_limited' },
    });
    expect(s.runChanges.map((c) => `${c.from}>${c.run.status}`)).toEqual([
      'running>paused',
      'running>paused',
      'paused>halted',
    ]);
    expect(await s.record(1)).toMatchObject({ state: 'retrying' });
  });

  it('pauses once when several sends hit the limit together', async () => {
    const s = await setUp();
    graph.failNext(metaFailure(130_429, 429, 1), { times: 3 });
    const results = await Promise.all([0, 1, 2].map((i) => s.send(i)));
    expect(results.map((r) => r.kind)).toEqual(['defer', 'defer', 'defer']);
    expect(s.runChanges).toHaveLength(1);
    expect((await s.readRun()).limitPauses).toBe(1);
  });

  it.each([
    ['a dropped connection', { kind: 'drop-connection' } as const],
    ['a gateway page', { kind: 'gateway-error', status: 502 } as const],
  ])('records unknown after one request on %s, and never retries', async (_name, failure) => {
    const s = await setUp();
    graph.failNext(failure, { when: sentTo(toOf(0)) });
    expect(await s.send(0)).toEqual({ kind: 'done' });
    expect(requestsTo(graph, toOf(0))).toHaveLength(1);
    expect(await s.record(0)).toMatchObject({ state: 'unknown', reason: 'delivery_unknown' });
    expect(s.changes[0]).toMatchObject({ decision: { action: 'delivery-unknown' } });
    expect(await s.send(0)).toEqual({ kind: 'done' });
    expect(requestsTo(graph, toOf(0))).toHaveLength(1);
  });

  it('records unknown when the answer has no message id', async () => {
    const s = await setUp({
      fetch: async (url, init) => {
        await fetch(url, init);
        return new Response('{"messaging_product":"whatsapp"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await s.send(0);
    expect(await s.record(0)).toMatchObject({ state: 'unknown', reason: 'delivery_unknown' });
  });

  it('tries a failed outcome write again', async () => {
    let failures = 2;
    const s = await setUp({
      store: (memory) =>
        Object.assign(Object.create(memory) as MemoryCampaignStore, {
          updateRecipient: async (...args: Parameters<CampaignStore['updateRecipient']>) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error('store unavailable');
            }
            return memory.updateRecipient(...args);
          },
        }),
    });
    expect(await s.send(0)).toEqual({ kind: 'done' });
    expect(await s.record(0)).toMatchObject({ state: 'sent' });
  });

  it('throws when the sent write keeps failing, and the next run records unknown without a request', async () => {
    const writes = vi.fn();
    const failing = await setUp({
      store: (memory) =>
        Object.assign(Object.create(memory) as MemoryCampaignStore, {
          updateRecipient: async () => {
            writes();
            throw new Error('store unavailable');
          },
          getCampaign: (id: string) => memory.getCampaign(id),
        }),
    });
    await expect(failing.send(7)).rejects.toThrow('store unavailable');
    expect(writes).toHaveBeenCalledTimes(4);
    expect(graph.accepted).toHaveLength(1);

    const step = createSendStep({
      store: failing.store,
      limiter: failing.limiter,
      recipients: { changed: async () => {}, reserve: async () => true },
      runs: { changed: async () => {} },
      options: resolveRunnerOptions({} as CampaignRunnerOptions),
      report: async () => {},
    });
    expect(await step.send(await failing.input(7))).toEqual({ kind: 'done' });
    expect(requestsTo(graph, toOf(7))).toHaveLength(1);
    expect(await failing.record(7)).toMatchObject({ state: 'unknown', reason: 'found_sending' });
  });

  it('reports the run it completes', async () => {
    const s = await setUp({ recipients: 2 });
    await s.store.finishPass('c1', 1, 1);
    await s.send(0);
    expect(s.runChanges).toHaveLength(0);
    graph.failNext(metaFailure(131_026), { when: sentTo(toOf(1)) });
    await s.send(1);
    expect(s.runChanges).toMatchObject([{ from: 'running', run: { status: 'completed' } }]);
  });

  it('reports a bucket that cannot be blocked, and still pauses', async () => {
    const s = await setUp({
      limiter: {
        ...openLimiter,
        block: async () => {
          throw new Error('bucket down');
        },
      },
    });
    graph.failNext(metaFailure(130_429, 429), { when: sentTo(toOf(0)) });
    expect((await s.send(0)).kind).toBe('defer');
    expect((await s.readRun()).status).toBe('paused');
    expect(s.reports).toMatchObject([{ source: 'bucket', campaignId: 'c1' }]);
  });

  it('never puts the access token in records, run state, events or reports', async () => {
    const s = await setUp({ runner: { haltAfterFailures: 1 } });
    graph.failNext(metaFailure(131_026), { when: sentTo(toOf(1)) });
    graph.failNext({ kind: 'drop-connection' }, { when: sentTo(toOf(2)) });
    graph.failNext(metaFailure(190, 401), { when: sentTo(toOf(3)) });
    for (const i of [0, 1, 2, 3]) await s.send(i);
    const everything = inspect(
      {
        records: await s.store.listRecipients('c1'),
        run: await s.readRun(),
        changes: s.changes,
        runChanges: s.runChanges,
        reports: s.reports,
      },
      { depth: 12, showHidden: true },
    );
    expect(everything).toContain('131026');
    expect(everything).not.toContain(graph.accessToken);
  });
});

describe('send step waits', () => {
  it('backs off from 1 s, doubling, with jitter up to the floor again, at most 60 s', () => {
    const low = () => 0;
    const high = () => 0.999_999;
    expect([0, 1, 2, 5, 6, 10].map((n) => retryDelayMs({}, n, low))).toEqual([
      1000, 2000, 4000, 32_000, 60_000, 60_000,
    ]);
    expect([0, 1, 2, 5].map((n) => retryDelayMs({}, n, high))).toEqual([1999, 3999, 7999, 60_000]);
  });

  it('waits at least Retry-After', () => {
    expect(retryDelayMs({ retryAfterMs: 90_000 }, 0, () => 0)).toBe(90_000);
    expect(retryDelayMs({ retryAfterMs: 10 }, 0, () => 0)).toBe(1000);
  });

  it('waits 4^k seconds for the pair limit, at most 15 minutes', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((k) => pairLimitDelayMs(k))).toEqual([
      1000, 4000, 16_000, 64_000, 256_000, 900_000, 900_000,
    ]);
    expect(retryDelayMs({ code: 131_056 }, 2)).toBe(16_000);
    expect(retryDelayMs({ code: 131_056, retryAfterMs: 30_000 }, 1)).toBe(30_000);
  });

  it('pauses for Retry-After, or 1 s doubling with the pauses in a row, at most 60 s', () => {
    expect(limitPauseMs(3, 2000)).toBe(2000);
    expect([0, 1, 2, 5, 6, 20].map((n) => limitPauseMs(n, undefined))).toEqual([
      1000, 2000, 4000, 32_000, 60_000, 60_000,
    ]);
    expect(limitPauseMs(0, 0)).toBe(1000);
  });
});
