/**
 * A seeded property test of the counters: random sequences of enqueues,
 * claims, send outcomes, statuses and pass ends, run step by step on the memory
 * store and, when Redis is available, the Redis store with the same clock.
 */
import { expect, it } from 'vitest';
import { encodeCallbackData } from '../src/ids.js';
import { MemoryCampaignStore, RedisCampaignStore } from '../src/index.js';
import { countsOf, PENDING_STATES, ZERO_COUNTERS } from '../src/status.js';
import type { CampaignStore, RecipientUpdate } from '../src/store/store.js';
import type { CampaignCounters, RecipientRecord, RunState, StatusUpdate } from '../src/types.js';
import { describeIfRedis, openRedisScope, redisUrl } from './support/redis.js';
import { expectInvariants, storedInput } from './support/store-contract.js';
import { manualClock } from './support/time.js';

const SEQUENCES = 1000;
const STEPS = 12;
const PARALLEL = 8;
const SEED = 20_261_001;
const KEYS = ['a', 'b', 'c'];

type Step =
  | { readonly kind: 'enqueue'; readonly keys: ReadonlyArray<string> }
  | { readonly kind: 'claim'; readonly key: string }
  | {
      readonly kind: 'outcome';
      readonly key: string;
      readonly state: RecipientUpdate['state'];
      readonly breaker: boolean;
      readonly guard: 'none' | 'from' | 'claim' | 'stale-claim';
    }
  | {
      readonly kind: 'status';
      readonly key: string;
      readonly status: string;
      readonly callbackData: boolean;
      readonly otherMessage: boolean;
      readonly pricing: boolean;
    }
  | { readonly kind: 'finish-pass' }
  | { readonly kind: 'new-pass' };

interface Snapshot {
  readonly run: RunState | undefined;
  readonly counters: CampaignCounters | undefined;
  readonly records: ReadonlyArray<RecipientRecord>;
}

/** A small, fast, seeded generator of numbers in [0, 1). */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(random: () => number, values: ReadonlyArray<T>): T {
  return values[Math.floor(random() * values.length)] as T;
}

function generate(random: () => number): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < STEPS; i += 1) {
    const roll = random();
    if (roll < 0.2) {
      const count = 1 + Math.floor(random() * 4);
      steps.push({
        kind: 'enqueue',
        keys: Array.from({ length: count }, () => pick(random, KEYS)),
      });
    } else if (roll < 0.38) {
      steps.push({ kind: 'claim', key: pick(random, KEYS) });
    } else if (roll < 0.62) {
      steps.push({
        kind: 'outcome',
        key: pick(random, KEYS),
        state: pick(random, ['sent', 'sent', 'retrying', 'failed', 'unknown', 'skipped'] as const),
        breaker: random() < 0.5,
        guard: pick(random, ['none', 'none', 'from', 'claim', 'stale-claim'] as const),
      });
    } else if (roll < 0.9) {
      steps.push({
        kind: 'status',
        key: pick(random, [...KEYS, 'zz']),
        status: pick(random, ['sent', 'delivered', 'read', 'read', 'failed', 'deleted', 'played']),
        callbackData: random() < 0.6,
        otherMessage: random() < 0.1,
        pricing: random() < 0.3,
      });
    } else if (roll < 0.96) {
      steps.push({ kind: 'finish-pass' });
    } else {
      steps.push({ kind: 'new-pass' });
    }
  }
  return steps;
}

/** Run one step against a store, given the snapshot taken before it. */
async function apply(
  store: CampaignStore,
  id: string,
  step: Step,
  before: Snapshot,
): Promise<unknown> {
  const pass = before.run?.pass ?? 1;
  switch (step.kind) {
    case 'enqueue':
      return store.enqueueRecipients(id, 1, pass, step.keys);
    case 'claim':
      return store.claimRecipient(id, 1, step.key);
    case 'outcome': {
      const claimedAt = before.records.find((r) => r.key === step.key)?.claimedAt ?? 0;
      return store.updateRecipient({
        campaignId: id,
        runAttempt: 1,
        key: step.key,
        state: step.state,
        ...(step.guard === 'from' ? { from: ['sending'] } : {}),
        ...(step.guard === 'claim' ? { claimedAt } : {}),
        ...(step.guard === 'stale-claim' ? { claimedAt: claimedAt - 1 } : {}),
        ...(step.state === 'sent'
          ? { messageId: `m.${id}.${step.key}`, messageStatus: 'accepted' }
          : {}),
        ...(step.state === 'failed' ? { reason: 'rejected', error: { code: 132012 } } : {}),
        ...(step.state === 'unknown' ? { reason: 'delivery_unknown' } : {}),
        ...(step.state === 'skipped' ? { reason: 'cancelled' } : {}),
        countsTowardBreaker: step.breaker,
      });
    }
    case 'status': {
      const messageId = `m.${id}.${step.key}${step.otherMessage ? '.x' : ''}`;
      const update: StatusUpdate = {
        messageId,
        status: step.status,
        timestamp: '1790000000',
        ...(step.callbackData
          ? {
              callbackData: encodeCallbackData({
                campaignId: id,
                runAttempt: 1,
                recipientKey: step.key,
              }),
            }
          : {}),
        ...(step.status === 'failed' ? { errors: [{ code: 131049, title: 'Not delivered' }] } : {}),
        ...(step.pricing
          ? { pricing: { billable: true, type: 'regular', category: 'marketing' } }
          : {}),
      };
      return store.applyStatus(update);
    }
    case 'finish-pass': {
      // The order of the skipped keys is not part of the contract.
      const ended = await store.finishPass(id, 1, pass);
      return ended && { ...ended, skipped: [...ended.skipped].sort() };
    }
    case 'new-pass': {
      const paused = await store.transitionRun(id, { kind: 'pause' });
      const resumed = await store.transitionRun(id, { kind: 'resume' });
      return { paused, resumed };
    }
  }
}

async function snapshot(store: CampaignStore, id: string): Promise<Snapshot> {
  const [campaign, page] = await Promise.all([
    store.getCampaign(id),
    store.listRecipients(id, { limit: 1000 }),
  ]);
  return { run: campaign?.run, counters: campaign?.counters, records: page.recipients };
}

function check(state: Snapshot, label: string): void {
  const counters = state.counters as CampaignCounters;
  expectInvariants(counters);
  const summed: Record<string, number> = { ...ZERO_COUNTERS };
  for (const record of state.records) {
    for (const [name, value] of Object.entries(countsOf(record)))
      summed[name] = (summed[name] ?? 0) + value;
  }
  expect(counters, label).toEqual(summed);
  const pending = state.records.filter((r) => PENDING_STATES.has(r.state)).length;
  if (pending === 0) {
    expect(counters.sent + counters.failed + counters.unknown + counters.skipped, label).toBe(
      counters.queued,
    );
  }
  if (state.run?.status === 'completed') expect(pending, label).toBe(0);
}

/** What a step did, to show that the sequences reach every kind of outcome. */
function outcomeOf(step: Step, result: unknown): string {
  if (result === null) return `${step.kind}: refused`;
  if (step.kind === 'claim' || step.kind === 'status') {
    return `${step.kind}: ${(result as { outcome: string }).outcome}`;
  }
  if (step.kind === 'outcome')
    return `outcome: ${(result as { record: RecipientRecord }).record.state}`;
  if (step.kind === 'finish-pass' && (result as { completed?: RunState }).completed) {
    return 'finish-pass: completed';
  }
  return `${step.kind}: applied`;
}

/** Run one sequence on every store, comparing them after every step. */
async function runSequence(
  n: number,
  makeStores: (now: () => number) => CampaignStore[],
  seen: Map<string, number>,
): Promise<void> {
  const random = seeded(SEED + n);
  const steps = generate(random);
  const clock = manualClock(Date.UTC(2026, 9, 1) + n * 1000);
  const stores = makeStores(clock.now);
  const id = `p${n}`;
  for (const store of stores) {
    await store.createCampaign(storedInput(id));
    await store.transitionRun(id, { kind: 'start' });
  }
  let before = await Promise.all(stores.map((s) => snapshot(s, id)));
  for (const [i, step] of steps.entries()) {
    const label = `sequence ${n} (seed ${SEED + n}), step ${i}: ${JSON.stringify(step)}`;
    const results = await Promise.all(
      stores.map((s, j) => apply(s, id, step, before[j] as Snapshot)),
    );
    const after = await Promise.all(stores.map((s) => snapshot(s, id)));
    for (const state of after) check(state, label);
    const outcome = outcomeOf(step, results[0]);
    seen.set(outcome, (seen.get(outcome) ?? 0) + 1);

    if (step.kind !== 'new-pass') {
      await Promise.all(stores.map((s, j) => apply(s, id, step, after[j] as Snapshot)));
      const replayed = await Promise.all(stores.map((s) => snapshot(s, id)));
      expect(replayed, `replaying ${label}`).toEqual(after);
    }
    for (let j = 1; j < stores.length; j += 1) {
      expect(results[j], `results of ${label}`).toEqual(results[0]);
      expect(after[j], `state after ${label}`).toEqual(after[0]);
    }
    before = after;
    clock.advance(1 + Math.floor(random() * 5));
  }
}

/** Every outcome the sequences must reach at least once. */
const EXPECTED_OUTCOMES = [
  'enqueue: applied',
  'enqueue: refused',
  'claim: claimed',
  'claim: in-flight',
  'claim: done',
  'claim: missing',
  'outcome: sent',
  'outcome: delivered',
  'outcome: read',
  'outcome: retrying',
  'outcome: failed',
  'outcome: unknown',
  'outcome: skipped',
  'outcome: refused',
  'status: applied',
  'status: unchanged',
  'status: parked',
  'status: ignored',
  'finish-pass: applied',
  'finish-pass: completed',
  'new-pass: applied',
];

async function runAll(makeStores: (now: () => number) => CampaignStore[]): Promise<void> {
  const seen = new Map<string, number>();
  let next = 0;
  const worker = async () => {
    while (next < SEQUENCES) {
      const n = next;
      next += 1;
      await runSequence(n, makeStores, seen);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  for (const outcome of EXPECTED_OUTCOMES) expect(seen.get(outcome), outcome).toBeGreaterThan(0);
}

it(`keeps the counters consistent through ${SEQUENCES} random sequences on the memory store, and replaying any step changes nothing`, async () => {
  await runAll((now) => [new MemoryCampaignStore({ now })]);
}, 60_000);

describeIfRedis()('counters on both stores', () => {
  it(`ends ${SEQUENCES} random sequences with the same records and counters on the memory and Redis stores`, async () => {
    const scope = await openRedisScope(redisUrl as string);
    try {
      await runAll((now) => [
        new MemoryCampaignStore({ now }),
        new RedisCampaignStore({ connection: scope.redis, prefix: scope.prefix, now }),
      ]);
    } finally {
      await scope.cleanup();
    }
  }, 180_000);
});
