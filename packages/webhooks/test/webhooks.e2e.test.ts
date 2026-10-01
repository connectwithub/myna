import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CloudApiClient, type DeliveryStatus } from '@mynakit/cloud-api';
import { type FakeGraphApi, startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type EventGroup,
  nextStatus,
  type StatusEvent,
  toNodeListener,
  WEBHOOK_EVENT_NAMES,
  type WebhookErrorContext,
  type WebhookEvent,
  type WebhookEventName,
  WebhookRouter,
  type WebhookRouterOptions,
  WebhookSignatureError,
} from '../src/index.js';
import { WebhookSimulator } from '../src/simulator/index.js';

// End to end over real HTTP: a node:http server with the Node listener, the
// webhook simulator posting to it, and the fake Graph API behind a real client.

const APP_SECRET = 'e2e-app-secret';
const PREVIOUS_SECRET = 'e2e-previous-app-secret';
const VERIFY_TOKEN = 'e2e-verify-token';
const USER = '15550001111';

/** Events that carry no dedupe key, so every delivery of them is dispatched. */
const KEYLESS: ReadonlyArray<WebhookEventName> = ['platform.error', 'change.unknown'];

interface ReportedError {
  readonly error: unknown;
  readonly context: WebhookErrorContext;
}

interface Hook {
  readonly router: WebhookRouter;
  readonly server: Server;
  /** The webhook URL: the listener answers on every path. */
  readonly url: string;
  readonly errors: ReportedError[];
}

const groupOf = (name: WebhookEventName) => name.slice(0, name.indexOf('.')) as EventGroup;
const GROUPS = [...new Set(WEBHOOK_EVENT_NAMES.map(groupOf))];

/** Add one to the count under `key`. */
function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function bytesOf(request: { rawBody?: Uint8Array | undefined }): Uint8Array {
  if (!request.rawBody) throw new Error('The simulator built a request without a body');
  return request.rawBody;
}

describe('webhooks over HTTP', () => {
  const open: Server[] = [];
  const sim = new WebhookSimulator({ appSecret: APP_SECRET });

  /** A router behind a real `node:http` server on 127.0.0.1, collecting what `onError` hears. */
  async function startHook(options: Partial<WebhookRouterOptions> = {}): Promise<Hook> {
    const errors: ReportedError[] = [];
    const router = new WebhookRouter({
      appSecret: APP_SECRET,
      verifyToken: VERIFY_TOKEN,
      onError: (error, context) => {
        errors.push({ error, context });
      },
      ...options,
    });
    const server = createServer(toNodeListener(router));
    open.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { router, server, url: `http://127.0.0.1:${port}/webhook`, errors };
  }

  afterEach(async () => {
    await Promise.all(
      open.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
    );
  });

  describe('the handshake', () => {
    it('echoes the challenge as plain text for the right token', async () => {
      const hook = await startHook();

      const answer = await fetch(
        `${hook.url}?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1158201444`,
      );

      expect(answer.status).toBe(200);
      expect(answer.headers.get('content-type')).toContain('text/plain');
      expect(await answer.text()).toBe('1158201444');
    });

    it('refuses a wrong token, a wrong mode and a missing challenge', async () => {
      const hook = await startHook();
      const get = (query: string) => fetch(`${hook.url}?${query}`).then((answer) => answer.status);

      expect(await get('hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1')).toBe(403);
      expect(
        await get(`hub.mode=unsubscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1`),
      ).toBe(403);
      expect(await get(`hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}`)).toBe(400);
    });

    it('answers other methods with 405 and the methods it allows', async () => {
      const hook = await startHook();

      const answer = await fetch(hook.url, { method: 'PUT' });

      expect(answer.status).toBe(405);
      expect(answer.headers.get('allow')).toBe('GET, POST');
    });
  });

  describe('events', () => {
    it('routes one payload per event name to its name, its group and the wildcard', async () => {
      const hook = await startHook();
      const byName = new Map<string, number>();
      const byGroup = new Map<string, number>();
      const everything: WebhookEvent[] = [];
      for (const name of WEBHOOK_EVENT_NAMES) hook.router.on(name, () => bump(byName, name));
      for (const group of GROUPS) hook.router.on(group, () => bump(byGroup, group));
      hook.router.on('*', (event) => {
        everything.push(event);
      });

      for (const name of WEBHOOK_EVENT_NAMES) {
        const result = await sim.deliver(hook.url, sim.build(name));
        expect(result.status, name).toBe(200);
      }

      expect(everything.map((event) => event.name)).toEqual([...WEBHOOK_EVENT_NAMES]);
      for (const name of WEBHOOK_EVENT_NAMES) expect(byName.get(name), name).toBe(1);
      for (const group of GROUPS) {
        const expected = WEBHOOK_EVENT_NAMES.filter((name) => groupOf(name) === group).length;
        expect(byGroup.get(group), group).toBe(expected);
      }
      expect(hook.errors).toEqual([]);
    });

    it('dispatches every kind of message once, in the order they were delivered', async () => {
      const hook = await startHook();
      const messages = WEBHOOK_EVENT_NAMES.filter((name) => groupOf(name) === 'message');
      const seen: string[] = [];
      hook.router.on('message', (event) => {
        seen.push(event.name);
      });

      for (const name of messages) await sim.deliver(hook.url, sim.build(name));

      expect(messages.length).toBeGreaterThan(15);
      expect(seen).toEqual(messages);
    });

    it('drops the redelivery of every keyed event and repeats the keyless ones', async () => {
      const hook = await startHook();
      const counts = new Map<string, number>();
      hook.router.on('*', (event) => bump(counts, event.name));
      const payloads = WEBHOOK_EVENT_NAMES.map((name) => sim.build(name));

      for (const payload of payloads) await sim.deliver(hook.url, payload);
      for (const payload of payloads) {
        const again = await sim.deliver(hook.url, payload);
        expect(again.status).toBe(200);
      }

      for (const name of WEBHOOK_EVENT_NAMES) {
        expect(counts.get(name), name).toBe(KEYLESS.includes(name) ? 2 : 1);
      }
    });

    it('dispatches a payload delivered twice once', async () => {
      const hook = await startHook();
      const texts: string[] = [];
      hook.router.on('message.text', (event) => {
        texts.push(event.text);
      });
      const payload = sim.build('message.text', { body: 'Hello' });

      const first = await sim.deliver(hook.url, payload);
      const second = await sim.deliver(hook.url, payload);

      expect([first.status, second.status]).toEqual([200, 200]);
      expect(texts).toEqual(['Hello']);
    });

    it('dispatches a batch in document order', async () => {
      const hook = await startHook();
      const seen: string[] = [];
      hook.router.on('*', (event) => {
        seen.push(event.name);
      });
      const batch = sim.batch([
        sim.build('message.text'),
        sim.build('status.delivered'),
        sim.build('message.image'),
      ]);

      await sim.deliver(hook.url, batch);

      expect(seen).toEqual(['message.text', 'status.delivered', 'message.image']);
    });

    it.each([true, false])(
      'verifies a body with non-ASCII text when the simulator escapes it: %s',
      async (escapeNonAscii) => {
        const hook = await startHook();
        const texts: string[] = [];
        hook.router.on('message.text', (event) => {
          texts.push(event.text);
        });
        const other = new WebhookSimulator({ appSecret: APP_SECRET, escapeNonAscii });

        const result = await other.deliver(
          hook.url,
          other.build('message.text', { body: 'café 😀' }),
        );

        expect(result.status).toBe(200);
        expect(texts).toEqual(['café 😀']);
        const sent = bytesOf(other.request(other.build('message.text', { body: 'café 😀' })));
        expect(sent.some((byte) => byte > 0x7f)).toBe(!escapeNonAscii);
      },
    );
  });

  describe('signatures and limits', () => {
    it('answers 401 to a signature that does not match, and runs no handler', async () => {
      const hook = await startHook();
      const seen: string[] = [];
      hook.router.on('*', (event) => {
        seen.push(event.name);
      });
      const payload = sim.build('message.text', { body: 'Hello' });

      const wrong = await sim.deliver(hook.url, payload, { signature: `sha256=${'0'.repeat(64)}` });
      const none = await sim.deliver(hook.url, payload, { signature: null });
      const other = await sim.deliver(hook.url, payload, { appSecret: 'another-secret' });

      expect([wrong.status, none.status, other.status]).toEqual([401, 401, 401]);
      expect(seen).toEqual([]);
      expect(hook.errors.map((reported) => reported.context.phase)).toEqual([
        'signature',
        'signature',
        'signature',
      ]);
      const reasons = hook.errors.map(({ error }) =>
        error instanceof WebhookSignatureError ? error.reason : 'not a signature error',
      );
      expect(reasons).toEqual(['mismatch', 'missing', 'mismatch']);
    });

    it('answers 401 to a body changed after it was signed, and runs no handler', async () => {
      const hook = await startHook();
      const seen: string[] = [];
      hook.router.on('*', (event) => {
        seen.push(event.name);
      });
      const signed = bytesOf(sim.request(sim.build('message.text', { body: 'Hello' })));
      const tampered = new TextEncoder().encode(
        new TextDecoder().decode(signed).replace('Hello', 'Hullo'),
      );

      const answer = await fetch(hook.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sim.sign(signed) },
        body: tampered,
      });

      expect(answer.status).toBe(401);
      expect(seen).toEqual([]);
    });

    it('answers 401 to a body whose signature was made over different bytes', async () => {
      const hook = await startHook();
      const seen: string[] = [];
      hook.router.on('*', (event) => {
        seen.push(event.name);
      });
      const payload = sim.build('message.text', { body: 'Hello' });
      const reserialised = new TextEncoder().encode(JSON.stringify(payload, null, 2));
      const compact = new TextEncoder().encode(JSON.stringify(payload));

      const answer = await fetch(hook.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sim.sign(compact) },
        body: reserialised,
      });

      expect(answer.status).toBe(401);
      expect(seen).toEqual([]);
    });

    it('accepts a payload signed with either secret while two are configured', async () => {
      const hook = await startHook({ appSecret: [APP_SECRET, PREVIOUS_SECRET] });
      const seen: string[] = [];
      hook.router.on('message.text', (event) => {
        seen.push(event.messageId);
      });

      const current = await sim.deliver(hook.url, sim.build('message.text'));
      const previous = await sim.deliver(hook.url, sim.build('message.text'), {
        appSecret: PREVIOUS_SECRET,
      });
      const third = await sim.deliver(hook.url, sim.build('message.text'), {
        appSecret: 'a-third-secret',
      });

      expect([current.status, previous.status, third.status]).toEqual([200, 200, 401]);
      expect(seen).toHaveLength(2);
    });

    it('answers 413 to a body over the cap, whatever its signature, and runs no handler', async () => {
      const hook = await startHook({ maxBodyBytes: 1_024 });
      const seen: string[] = [];
      hook.router.on('*', (event) => {
        seen.push(event.name);
      });
      const body = new TextEncoder().encode('x'.repeat(2_048));

      const answer = await fetch(hook.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sim.sign(body) },
        body,
      });

      expect(answer.status).toBe(413);
      expect(seen).toEqual([]);
    });

    it('answers 200 when a handler throws, and still runs the other handlers and events', async () => {
      const hook = await startHook();
      const survivors: string[] = [];
      hook.router.on('message.text', () => {
        throw new Error('handler failed');
      });
      hook.router.on('message.text', (event) => {
        survivors.push(event.text);
      });
      const batch = sim.batch([
        sim.build('message.text', { body: 'one' }),
        sim.build('message.text', { body: 'two' }),
      ]);

      const result = await sim.deliver(hook.url, batch);

      expect(result.status).toBe(200);
      expect(survivors).toEqual(['one', 'two']);
      expect(hook.errors.map((reported) => reported.context.phase)).toEqual(['handler', 'handler']);
      expect(hook.errors.map((reported) => reported.context.event?.name)).toEqual([
        'message.text',
        'message.text',
      ]);
    });
  });

  describe('sends and the status loop', () => {
    let graph: FakeGraphApi;
    let wa: CloudApiClient;

    beforeAll(async () => {
      graph = await startFakeGraphApi({
        templates: [
          {
            id: '400000000000001',
            name: 'spring_offer',
            language: 'en_US',
            status: 'APPROVED',
            category: 'MARKETING',
            components: [{ type: 'BODY', text: 'Our spring offer is here.' }],
          },
        ],
      });
    });
    afterAll(() => graph.close());
    beforeEach(() => {
      graph.reset();
      wa = new CloudApiClient({
        accessToken: graph.accessToken,
        phoneNumberId: graph.phoneNumberId,
        baseUrl: graph.baseUrl,
      });
    });

    /** A webhook endpoint that keeps every status event and folds them with `nextStatus`. */
    async function startStatusHook() {
      const hook = await startHook();
      const events: StatusEvent[] = [];
      const progress = new Map<string, DeliveryStatus>();
      hook.router.on('status', (event) => {
        events.push(event);
        const next = nextStatus(progress.get(event.messageId), event.status);
        if (next !== undefined) progress.set(event.messageId, next);
      });
      return { ...hook, events, progress };
    }

    it('delivers sent, delivered and read for a template send, in that order', async () => {
      const hook = await startStatusHook();
      const loop = sim.loop(graph, hook.url);

      const { id } = await wa.messages.sendTemplate({
        to: USER,
        name: 'spring_offer',
        language: 'en_US',
        callbackData: 'campaign-7',
      });
      const results = await loop.flush();

      expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
      const mine = hook.events.filter((event) => event.messageId === id);
      expect(mine.map((event) => event.name)).toEqual([
        'status.sent',
        'status.delivered',
        'status.read',
      ]);
      expect(mine.map((event) => event.recipientId)).toEqual([USER, USER, USER]);
      expect(mine.map((event) => event.callbackData)).toEqual([
        'campaign-7',
        'campaign-7',
        'campaign-7',
      ]);
      expect(mine[0]?.pricing).toMatchObject({
        billable: true,
        type: 'regular',
        category: 'marketing',
      });
      expect(mine[2]?.pricing).toBeUndefined();
      expect(
        mine.reduce<DeliveryStatus | undefined>((s, e) => nextStatus(s, e.status), undefined),
      ).toBe('read');
      expect(hook.progress.get(id)).toBe('read');
    });

    it('prices a text send as free customer service', async () => {
      const hook = await startStatusHook();
      const loop = sim.loop(graph, hook.url);

      await wa.messages.sendText({ to: USER, body: 'Hello' });
      await loop.flush();

      expect(hook.events[0]?.pricing).toMatchObject({
        billable: false,
        type: 'free_customer_service',
        category: 'service',
      });
    });

    it.each([
      ['forward', ['sent', 'delivered', 'read']],
      ['reverse', ['read', 'delivered', 'sent']],
    ] as const)(
      'ends two sends at read when their statuses arrive in %s order',
      async (order, arrival) => {
        const hook = await startStatusHook();
        const loop = sim.loop(graph, hook.url, { order });

        const text = await wa.messages.sendText({ to: USER, body: 'Hello' });
        const template = await wa.messages.sendTemplate({
          to: '15550002222',
          name: 'spring_offer',
          language: 'en_US',
        });
        const results = await loop.flush();

        expect(results).toHaveLength(6);
        for (const { id } of [text, template]) {
          const statuses = hook.events.filter((event) => event.messageId === id);
          expect(statuses.map((event) => event.status)).toEqual([...arrival]);
          expect(hook.progress.get(id)).toBe('read');
        }
      },
    );

    it('delivers nothing on a second flush, and only the new send after a reset', async () => {
      const hook = await startStatusHook();
      const loop = sim.loop(graph, hook.url);
      await wa.messages.sendText({ to: USER, body: 'one' });
      expect(await loop.flush()).toHaveLength(3);

      expect(await loop.flush()).toEqual([]);

      graph.reset();
      const { id } = await wa.messages.sendText({ to: USER, body: 'two' });
      const results = await loop.flush();
      expect(results).toHaveLength(3);
      expect(hook.events.slice(3).every((event) => event.messageId === id)).toBe(true);
    });

    it('delivers a failed status, classified, when the plan says the send fails', async () => {
      const hook = await startStatusHook();
      const loop = sim.loop(graph, hook.url, {
        plan: [{ status: 'failed', code: 131026 }],
      });

      const { id } = await wa.messages.sendText({ to: USER, body: 'Hello' });
      await loop.flush();

      const [failed] = hook.events;
      expect(failed?.name).toBe('status.failed');
      expect(failed?.errors[0]).toMatchObject({
        code: 131026,
        category: 'recipient',
        retryable: false,
      });
      expect(hook.progress.get(id)).toBe('failed');
    });

    it('delivers on a timer after start() until stop()', async () => {
      const hook = await startStatusHook();
      const loop = sim.loop(graph, hook.url);

      loop.start(10);
      const { id } = await wa.messages.sendText({ to: USER, body: 'Hello' });
      await vi.waitFor(() => expect(hook.progress.get(id)).toBe('read'), { timeout: 2_000 });
      await loop.stop();

      expect(hook.events.filter((event) => event.messageId === id)).toHaveLength(3);
    });
  });
});
