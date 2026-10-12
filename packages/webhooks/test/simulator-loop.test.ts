import {
  CloudApiClient,
  classifyMetaError,
  type DeliveryStatus,
  nextStatus,
} from '@mynakit/cloud-api';
import { type FakeGraphApi, startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { toWebhookEvents } from '../src/events/split.js';
import type { StatusEvent, WebhookEvent } from '../src/events/types.js';
import type { WebhookRouter } from '../src/router/router.js';
import type { WebhookRequest, WebhookResponse } from '../src/router/types.js';
import { verifySignature } from '../src/signature.js';
import { sampleUserId } from '../src/simulator/builders/context.js';
import { WebhookSimulator } from '../src/simulator/simulator.js';
import type { StatusLoop } from '../src/simulator/types.js';

const SECRET = 'loop-test-secret';
const NOW = new Date('2026-10-01T12:00:00.000Z');
const NOW_SECONDS = NOW.getTime() / 1000;

const MARKETING_TEMPLATE = {
  id: '400000000000001',
  name: 'spring_sale',
  language: 'en_US',
  status: 'APPROVED',
  category: 'MARKETING',
  components: [{ type: 'BODY', text: 'Spring sale: 20% off this week' }],
};

/** A status event as the stand-in router saw it. */
type Status = StatusEvent & { readonly update: Record<string, unknown> };

/**
 * Stands in for a router: checks the signature, splits the body, records every
 * status event and folds each message's statuses with `nextStatus`. `failNext`
 * makes the next call throw, as a crashed endpoint would.
 */
function standInRouter() {
  const statuses: Status[] = [];
  const events: WebhookEvent[] = [];
  const folded = new Map<string, DeliveryStatus | undefined>();
  let deliveries = 0;
  let crashes = 0;
  let failNext = false;
  const router = {
    async handle(request: WebhookRequest): Promise<WebhookResponse> {
      if (failNext) {
        failNext = false;
        crashes += 1;
        throw new Error('endpoint crashed');
      }
      deliveries += 1;
      const body = request.rawBody ?? new Uint8Array();
      const headers = request.headers as Record<string, string>;
      if (!verifySignature(body, headers['x-hub-signature-256'], SECRET).ok) {
        return { status: 401, headers: {}, body: '' };
      }
      for (const event of toWebhookEvents(JSON.parse(new TextDecoder().decode(body))).events) {
        events.push(event);
        if (!event.name.startsWith('status.')) continue;
        const status = event as Status;
        statuses.push(status);
        const id = status.update.id as string;
        folded.set(id, nextStatus(folded.get(id), status.update.status as string));
      }
      return { status: 200, headers: {}, body: '' };
    },
  };
  return {
    router: router as unknown as WebhookRouter,
    statuses,
    events,
    folded,
    deliveries: () => deliveries,
    crashes: () => crashes,
    failNextCall: () => {
      failNext = true;
    },
  };
}

/** The `status` values delivered for one wamid, in delivery order. */
function sequenceOf(statuses: ReadonlyArray<Status>, id: string): string[] {
  return statuses.filter((s) => s.update.id === id).map((s) => s.update.status as string);
}

async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('WebhookSimulator.loop', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;
  let sim: WebhookSimulator;
  let loop: StatusLoop | undefined;

  beforeAll(async () => {
    graph = await startFakeGraphApi({ templates: [MARKETING_TEMPLATE] });
  });
  afterAll(() => graph.close());
  beforeEach(() => {
    graph.reset();
    wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: { baseDelayMs: 0, maxDelayMs: 5 },
    });
    sim = new WebhookSimulator({ appSecret: SECRET, now: () => NOW });
  });
  afterEach(async () => {
    await loop?.stop().catch(() => undefined);
    loop = undefined;
  });

  async function sendThree() {
    return [
      await wa.messages.sendText({ to: '+15550001111', body: 'Your order shipped' }),
      await wa.messages.sendText({ to: '15550002222', body: 'Hi', callbackData: 'order-42' }),
      await wa.messages.sendText({ to: '+15550003333', body: 'Thanks!' }),
    ];
  }

  it('delivers sent, delivered and read for every send, in order per message', async () => {
    const sent = await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router);

    const results = await loop.flush();
    expect(results).toHaveLength(9);
    expect(results.every((result) => result.status === 200)).toBe(true);
    for (const message of sent) {
      expect(sequenceOf(target.statuses, message.id)).toEqual(['sent', 'delivered', 'read']);
      expect(target.folded.get(message.id)).toBe('read');
    }
    // Round by round: every send's sent, then every send's delivered, then read.
    expect(target.statuses.map((s) => s.update.status)).toEqual([
      ...['sent', 'sent', 'sent'],
      ...['delivered', 'delivered', 'delivered'],
      ...['read', 'read', 'read'],
    ]);
  });

  it('echoes the recipient without + and the callback data, one second apart', async () => {
    const sent = await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    await loop.flush();

    const recipients = ['15550001111', '15550002222', '15550003333'];
    for (const [index, message] of sent.entries()) {
      const mine = target.statuses.filter((s) => s.update.id === message.id);
      expect(mine.map((s) => s.update.recipient_id)).toEqual(Array(3).fill(recipients[index]));
      expect(mine.map((s) => s.update.timestamp)).toEqual(
        [0, 1, 2].map((offset) => String(NOW_SECONDS + offset)),
      );
      expect(mine.map((s) => s.update.biz_opaque_callback_data)).toEqual(
        Array(3).fill(index === 1 ? 'order-42' : undefined),
      );
      expect(mine.map((s) => s.callbackData)).toEqual(
        Array(3).fill(index === 1 ? 'order-42' : undefined),
      );
    }
  });

  it('names a phone recipient by number and sample user id, and lists them on sent, delivered and read', async () => {
    const message = await wa.messages.sendText({ to: '+15550002222', body: 'Hi' });
    const target = standInRouter();
    loop = sim.loop(graph, target.router, {
      plan: ['sent', 'delivered', 'read', { status: 'failed', code: 131026 }],
    });
    await loop.flush();

    const userId = sampleUserId('15550002222');
    const [sent, delivered, read, failed] = target.statuses;
    for (const status of [sent, delivered, read]) {
      expect(status?.update).toMatchObject({
        recipient_id: '15550002222',
        recipient_user_id: userId,
      });
      expect(status?.contact).toEqual({
        profile: { name: 'Test User' },
        wa_id: '15550002222',
        user_id: userId,
      });
      expect(status?.user).toMatchObject({ key: userId, phone: '15550002222', userId });
    }
    expect(failed?.update).toMatchObject({ id: message.id, recipient_id: '15550002222' });
    expect(failed?.update).not.toHaveProperty('recipient_user_id');
    expect(failed?.contact).toBeUndefined();
    expect(failed?.user).toMatchObject({ key: '15550002222', userId: undefined });
  });

  it('names a recipient sent to by business-scoped user id by that id alone', async () => {
    const bsuid = 'US.40000000000000000001';
    const message = await wa.messages.sendText({ recipient: bsuid, body: 'Hi' });
    const target = standInRouter();
    loop = sim.loop(graph, target.router, {
      plan: ['sent', 'delivered', 'read', { status: 'failed', code: 131026 }],
    });
    await loop.flush();

    expect(target.statuses.map((s) => s.name)).toEqual([
      'status.sent',
      'status.delivered',
      'status.read',
      'status.failed',
    ]);
    for (const status of target.statuses) {
      expect(status.update).toMatchObject({ id: message.id, recipient_user_id: bsuid });
      expect(status.update).not.toHaveProperty('recipient_id');
      expect(status.user).toEqual({
        key: bsuid,
        userId: bsuid,
        parentUserId: undefined,
        phone: undefined,
        username: undefined,
        profileName: status.name === 'status.failed' ? undefined : 'Test User',
      });
    }
    for (const status of target.statuses.slice(0, 3)) {
      expect(status.contact).toEqual({ profile: { name: 'Test User' }, user_id: bsuid });
    }
    expect(target.statuses[3]?.contact).toBeUndefined();
  });

  it('names the fake phone number and business account', async () => {
    await wa.messages.sendText({ to: '+15550001111', body: 'hi' });
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    await loop.flush();
    for (const status of target.statuses) {
      expect(status.wabaId).toBe(graph.businessAccountId);
      expect(status.phoneNumberId).toBe(graph.phoneNumberId);
    }
  });

  it('delivers nothing on a second flush', async () => {
    await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    await loop.flush();
    expect(await loop.flush()).toEqual([]);
    expect(target.deliveries()).toBe(9);
  });

  it('follows a plan function, failing one recipient with a classified code', async () => {
    const sent = await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router, {
      plan: (message) =>
        (message.payload as { to: string }).to === '15550002222'
          ? [{ status: 'failed', code: 131026 }]
          : ['sent', 'delivered', 'read'],
    });
    await loop.flush();

    const failed = target.statuses.filter((s) => s.name === 'status.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.update.id).toBe(sent[1]?.id);
    const errors = failed[0]?.update.errors as Array<{ code: number; title: string }>;
    expect(errors).toEqual([expect.objectContaining({ code: 131026, title: expect.any(String) })]);
    expect(classifyMetaError({ code: errors[0]?.code ?? 0 }).category).toBe('recipient');
    expect(failed[0]?.errors).toEqual([
      expect.objectContaining({ code: 131026, category: 'recipient', retryable: false }),
    ]);
    expect(failed[0]?.update).not.toHaveProperty('pricing');
    expect(target.folded.get(sent[1]?.id ?? '')).toBe('failed');
    expect(target.folded.get(sent[0]?.id ?? '')).toBe('read');
  });

  it('takes a fixed plan, including played and deleted', async () => {
    const [message] = await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router, { plan: ['sent', 'delivered', 'read', 'played'] });
    await loop.flush();
    expect(sequenceOf(target.statuses, message?.id ?? '')).toEqual([
      'sent',
      'delivered',
      'read',
      'played',
    ]);
    expect(target.folded.get(message?.id ?? '')).toBe('played');

    graph.reset();
    const again = await wa.messages.sendText({ to: '+15550001111', body: 'x' });
    const deleting = sim.loop(graph, target.router, { plan: ['sent', 'delivered', 'deleted'] });
    await deleting.flush();
    expect(target.folded.get(again.id)).toBe('deleted');
  });

  it('prices template sends at their template category and other sends as service', async () => {
    const template = await wa.messages.sendTemplate({
      to: '+15550001111',
      name: 'spring_sale',
      language: 'en_US',
    });
    const unknown = await wa.messages.sendTemplate({
      to: '+15550001111',
      name: 'not_seeded',
      language: 'en_US',
    });
    const text = await wa.messages.sendText({ to: '+15550001111', body: 'hi' });
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    await loop.flush();

    const pricingOf = (id: string, status: string) =>
      target.statuses.find((s) => s.update.id === id && s.update.status === status)?.update.pricing;
    for (const status of ['sent', 'delivered']) {
      expect(pricingOf(template.id, status)).toEqual({
        billable: true,
        pricing_model: 'PMP',
        type: 'regular',
        category: 'marketing',
      });
      expect(pricingOf(unknown.id, status)).toMatchObject({ type: 'regular', category: 'utility' });
      expect(pricingOf(text.id, status)).toEqual({
        billable: false,
        pricing_model: 'PMP',
        type: 'free_customer_service',
        category: 'service',
      });
    }
    expect(pricingOf(template.id, 'read')).toBeUndefined();
    for (const status of target.statuses) expect(status.update).not.toHaveProperty('conversation');
  });

  it('delivers each plan back to front with order: reverse, and the reducer still ends at read', async () => {
    const sent = await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router, { order: 'reverse' });
    await loop.flush();
    for (const message of sent) {
      expect(sequenceOf(target.statuses, message.id)).toEqual(['read', 'delivered', 'sent']);
      expect(target.folded.get(message.id)).toBe('read');
    }
  });

  it('starts over after the fake is reset and delivers only the new sends', async () => {
    await wa.messages.sendText({ to: '+15550001111', body: 'first' });
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    await loop.flush();

    graph.reset();
    const fresh = await wa.messages.sendText({ to: '+15550001111', body: 'second' });
    const results = await loop.flush();
    expect(results).toHaveLength(3);
    expect(target.statuses.slice(3).map((status) => status.update.id)).toEqual(
      Array(3).fill(fresh.id),
    );
  });

  it('notices a reset even when more sends follow it than came before', async () => {
    await wa.messages.sendText({ to: '+15550001111', body: 'one' });
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    await loop.flush();

    graph.reset();
    await wa.messages.sendText({ to: '+15550001111', body: 'two' });
    await wa.messages.sendText({ to: '+15550001111', body: 'three' });
    expect(await loop.flush()).toHaveLength(6);
  });

  it('sends one payload per flush with batch: true', async () => {
    const sent = await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router, { batch: true });
    const results = await loop.flush();
    expect(results).toHaveLength(1);
    expect(target.deliveries()).toBe(1);
    // Each status lists its recipient in contacts, and batch() joins only
    // changes that list the same contacts: three recipients stay apart.
    expect(results[0]?.payload.entry).toHaveLength(1);
    const changes = results[0]?.payload.entry[0]?.changes ?? [];
    expect(changes).toHaveLength(9);
    for (const change of changes) {
      const value = change.value as { contacts: unknown[]; statuses: unknown[] };
      expect(value.statuses).toHaveLength(1);
      expect(value.contacts).toHaveLength(1);
    }
    expect(target.statuses).toHaveLength(9);
    for (const message of sent) expect(target.folded.get(message.id)).toBe('read');
    expect(await loop.flush()).toEqual([]);
  });

  it('batches the statuses of sends to one recipient into one change', async () => {
    const sent = [
      await wa.messages.sendText({ to: '+15550001111', body: 'One' }),
      await wa.messages.sendText({ to: '+15550001111', body: 'Two' }),
    ];
    const target = standInRouter();
    loop = sim.loop(graph, target.router, { batch: true });
    const results = await loop.flush();
    expect(results).toHaveLength(1);
    const changes = results[0]?.payload.entry[0]?.changes ?? [];
    expect(changes).toHaveLength(1);
    const value = changes[0]?.value as { contacts: unknown[]; statuses: unknown[] };
    expect(value.contacts).toEqual([
      {
        profile: { name: 'Test User' },
        wa_id: '15550001111',
        user_id: sampleUserId('15550001111'),
      },
    ]);
    expect(value.statuses).toHaveLength(6);
    for (const message of sent) expect(target.folded.get(message.id)).toBe('read');
  });

  it('keeps a status whose delivery failed for the next flush', async () => {
    const [message] = await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    target.failNextCall();
    await expect(loop.flush()).rejects.toThrow('endpoint crashed');
    expect(target.statuses).toHaveLength(0);

    const results = await loop.flush();
    expect(results).toHaveLength(9);
    expect(sequenceOf(target.statuses, message?.id ?? '')).toEqual(['sent', 'delivered', 'read']);
  });

  it('flushes on a timer after start() and stops on stop()', async () => {
    const sent = await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    loop.start(10);
    await until(() => target.statuses.length === 9, 2_000);
    await loop.stop();
    for (const message of sent) expect(target.folded.get(message.id)).toBe('read');

    await wa.messages.sendText({ to: '+15550001111', body: 'after stop' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(target.statuses).toHaveLength(9);
  });

  it('stops the timer on a failed flush and reports the error from stop()', async () => {
    await sendThree();
    const target = standInRouter();
    loop = sim.loop(graph, target.router);
    target.failNextCall();
    loop.start(5);
    await until(() => target.crashes() === 1, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(target.deliveries()).toBe(0);
    await expect(loop.stop()).rejects.toThrow('endpoint crashed');
    expect(target.statuses).toHaveLength(0);
    // The statuses are still queued for a later flush.
    expect(await loop.flush()).toHaveLength(9);
  });

  it('refuses a negative interval', () => {
    loop = sim.loop(graph, standInRouter().router);
    expect(() => loop?.start(-1)).toThrow(/intervalMs/);
  });
});
