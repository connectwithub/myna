import { afterEach, describe, expect, it } from 'vitest';
import {
  type Audience,
  audienceFromArray,
  audienceFromIterable,
  type Campaign,
  type CampaignRecipient,
  type CampaignRunner,
} from '../src/index.js';
import { invalidRecipientKey } from '../src/runner/enqueue.js';
import { acceptedTo, distinctCount } from './support/fake-graph.js';
import { type Harness, recipient, recipients, startHarness } from './support/harness.js';
import { waitFor } from './support/time.js';

async function collect(audience: Audience): Promise<CampaignRecipient[]> {
  const out: CampaignRecipient[] = [];
  for await (const r of audience) out.push(r);
  return out;
}

async function waitForStatus(
  runner: CampaignRunner,
  campaignId: string,
  status: Campaign['run']['status'],
): Promise<Campaign> {
  return waitFor(
    async () => {
      const campaign = await runner.get(campaignId);
      return campaign?.run.status === status ? campaign : undefined;
    },
    { message: `${campaignId} to be ${status}` },
  );
}

describe('audienceFromArray', () => {
  it('counts and yields the array, from the start on every read', async () => {
    const list = recipients(3);
    const audience = audienceFromArray(list);
    expect(await audience.count()).toBe(3);
    expect(await collect(audience)).toEqual(list);
    expect(await collect(audience)).toEqual(list);
  });

  it('reads the array as it is at each read', async () => {
    const list = recipients(2);
    const audience = audienceFromArray(list);
    list.push(recipient(9));
    expect(await audience.count()).toBe(3);
    expect((await collect(audience)).map((r) => r.key)).toEqual(['r0', 'r1', 'r9']);
  });
});

describe('audienceFromIterable', () => {
  it('reads a fresh iterable from a function on every read, with the count as a function', async () => {
    let made = 0;
    const audience = audienceFromIterable(
      async function* () {
        made += 1;
        yield* recipients(3);
      },
      { count: async () => 3 },
    );
    expect(await audience.count()).toBe(3);
    expect(await collect(audience)).toEqual(recipients(3));
    expect(await collect(audience)).toEqual(recipients(3));
    expect(made).toBe(2);
  });

  it('reads a sync iterable such as an array or a Set more than once', async () => {
    const audience = audienceFromIterable(new Set(recipients(2)), { count: 2 });
    expect(await audience.count()).toBe(2);
    expect(await collect(audience)).toEqual(recipients(2));
    expect(await collect(audience)).toEqual(recipients(2));
  });

  it('reads a generator object once, and refuses a second read instead of yielding nothing', async () => {
    async function* generate() {
      yield* recipients(2);
    }
    const audience = audienceFromIterable(generate(), { count: 2 });
    expect(await collect(audience)).toEqual(recipients(2));
    expect(() => audience[Symbol.asyncIterator]()).toThrow(/fresh iterable/);
  });

  it('refuses a count that is not a whole number, 0 or more', () => {
    for (const count of [-1, 1.5, Number.NaN]) {
      expect(() => audienceFromIterable([], { count })).toThrow(RangeError);
    }
  });

  it('passes return() through, so a source can release what it holds', async () => {
    let closed = false;
    const audience = audienceFromIterable(
      async function* () {
        try {
          yield* recipients(5);
        } finally {
          closed = true;
        }
      },
      { count: 5 },
    );
    const iterator = audience[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    expect(closed).toBe(true);
  });
});

describe('invalidRecipientKey', () => {
  it('keeps a valid key, falls back to the digits of to, and else derives a stable stand-in', () => {
    expect(invalidRecipientKey({ to: 'nope', key: 'k1' })).toBe('k1');
    expect(invalidRecipientKey({ to: '+1 555 000 1234' })).toBe('15550001234');
    const standIn = invalidRecipientKey({ to: '1555', key: 'has space' });
    expect(standIn).toMatch(/^invalid\.[0-9a-f]{40}$/);
    expect(invalidRecipientKey({ to: '1555', key: 'has space' })).toBe(standIn);
    expect(invalidRecipientKey(null)).toMatch(/^invalid\./);
    expect(invalidRecipientKey({ to: 'x' })).not.toBe(invalidRecipientKey({ to: 'y' }));
  });

  it('falls back to a recipient that looks like a user id, after the digits of to', () => {
    const body = 7;
    expect(invalidRecipientKey({ recipient: 'nope', key: 'k2' })).toBe('k2');
    expect(invalidRecipientKey({ recipient: 'US.abc123', body })).toBe('US.abc123');
    expect(invalidRecipientKey({ recipient: 'US.ENT.abc123', body })).toBe('US.ENT.abc123');
    // Both fields: the digits of to come first, then the user id.
    expect(invalidRecipientKey({ to: '+15550001234', recipient: 'US.abc123' })).toBe('15550001234');
    expect(invalidRecipientKey({ to: 'x', recipient: 'US.abc123' })).toBe('US.abc123');
  });

  it('gives a recipient that does not look like a user id the stand-in', () => {
    for (const recipient of ['15550001234', '+15550001234', 'us.abc123', 'US.abc 123', 'US.a|b']) {
      const key = invalidRecipientKey({ recipient });
      expect(key, recipient).toMatch(/^invalid\.[0-9a-f]{40}$/);
      expect(invalidRecipientKey({ recipient })).toBe(key);
    }
    // A recipient holding a phone number never takes the key of that number's valid row.
    expect(invalidRecipientKey({ recipient: '15550001234' })).not.toBe('15550001234');
    // A key that is given but not valid rules out every fallback.
    expect(invalidRecipientKey({ recipient: 'US.abc123', key: 'has space' })).toMatch(/^invalid\./);
  });
});

describe('audiences in a run', () => {
  let harness: Harness;
  afterEach(() => harness.close());

  async function runWith(audiences: Record<string, Audience>) {
    harness = await startHarness();
    const runner = harness.createRunner({
      audience: (campaign) => audiences[campaign.id] ?? audienceFromArray([]),
    });
    await runner.run();
    return runner;
  }

  it('gives the same run from an array, an async generator, and either kind of count', async () => {
    const list = recipients(25);
    const runner = await runWith({
      a: audienceFromArray(list),
      b: audienceFromIterable(
        async function* () {
          yield* list;
        },
        { count: list.length },
      ),
      c: audienceFromIterable(
        async function* () {
          yield* list;
        },
        { count: () => list.length },
      ),
    });
    const results: Campaign[] = [];
    for (const id of ['a', 'b', 'c']) {
      await runner.create(harness.campaign(id));
      results.push(await waitForStatus(runner, id, 'completed'));
    }
    for (const done of results) {
      expect(done.counters).toEqual(results[0]?.counters);
      expect(done.run.total).toBe(25);
    }
    expect(results[0]?.counters).toMatchObject({ queued: 25, sent: 25 });
    for (const id of ['a', 'b', 'c']) {
      const page = await runner.recipients(id, { limit: 100 });
      expect(page.recipients.map((r) => r.key).sort()).toEqual(list.map((r) => r.key).sort());
    }
    expect(harness.graph.accepted).toHaveLength(75);
  });

  it('sends a duplicate key once', async () => {
    const runner = await runWith({
      c1: audienceFromArray([
        { to: '15559990001', key: 'dup' },
        ...recipients(3),
        { to: '15559990002', key: 'dup' },
        { to: '+15559990003' },
        { to: '15559990003' },
        { recipient: 'US.dup1' },
        { recipient: 'US.dup1', body: ['again'] },
      ]),
    });
    await runner.create(harness.campaign('c1'));
    const done = await waitForStatus(runner, 'c1', 'completed');
    expect(done.counters).toMatchObject({ queued: 6, sent: 6, skipped: 0 });
    expect(acceptedTo(harness.graph)).toContain('15559990001');
    expect(acceptedTo(harness.graph)).not.toContain('15559990002');
    expect(acceptedTo(harness.graph).filter((to) => to === '+15559990003')).toHaveLength(1);
    expect(acceptedTo(harness.graph).filter((id) => id === 'US.dup1')).toHaveLength(1);
    expect(harness.graph.accepted).toHaveLength(6);
  });

  it('records invalid recipients skipped and completes the run', async () => {
    const runner = await runWith({
      c1: audienceFromArray([
        ...recipients(3),
        { to: 'not-a-number', key: 'k-bad-to' },
        { to: '15550009999', key: 'bad key' },
        { to: 'none' },
        null as unknown as CampaignRecipient,
        { to: '15550008888', key: 'k-bad-body', body: 7 } as unknown as CampaignRecipient,
      ]),
    });
    await runner.create(harness.campaign('c1'));
    const done = await waitForStatus(runner, 'c1', 'completed');
    expect(done.counters).toMatchObject({ queued: 8, sent: 3, skipped: 5 });
    const skipped = await runner.recipients('c1', { states: ['skipped'] });
    expect(skipped.recipients.every((r) => r.reason === 'invalid_recipient')).toBe(true);
    expect(skipped.recipients.map((r) => r.key)).toEqual(
      expect.arrayContaining(['k-bad-to', 'k-bad-body']),
    );
    expect(harness.graph.accepted).toHaveLength(3);
  });

  it('completes when the count differs from what the audience yields', async () => {
    const list = recipients(10);
    const runner = await runWith({
      more: audienceFromIterable(list, { count: 50 }),
      fewer: audienceFromIterable(list, { count: 2 }),
    });
    await runner.create(harness.campaign('more'));
    await runner.create(harness.campaign('fewer'));
    const more = await waitForStatus(runner, 'more', 'completed');
    const fewer = await waitForStatus(runner, 'fewer', 'completed');
    expect(more.run.total).toBe(50);
    expect(fewer.run.total).toBe(2);
    expect(more.counters.sent).toBe(10);
    expect(fewer.counters.sent).toBe(10);
    expect(distinctCount(acceptedTo(harness.graph))).toBe(10);
  });

  it('completes an empty audience at once', async () => {
    const runner = await runWith({ c1: audienceFromArray([]) });
    await runner.create(harness.campaign('c1'));
    const done = await waitForStatus(runner, 'c1', 'completed');
    expect(done.counters).toMatchObject({ queued: 0, sent: 0 });
    expect(done.run.total).toBe(0);
    expect(harness.graph.requests).toHaveLength(0);
  });
});
