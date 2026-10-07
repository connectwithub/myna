import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CloudApiClient, NetworkError, RecipientError } from '../src/index.js';
import {
  type FakeGraphApi,
  type FakeStoredTemplate,
  type RecordedRequest,
  startFakeGraphApi,
} from '../src/testing/index.js';

// The router itself, over real HTTP: token check, failure queue, request log and
// the answer for routes it does not know.
describe('fake Graph API router', () => {
  const seed: FakeStoredTemplate[] = [
    {
      id: '400000000000001',
      name: 'order_update',
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Hi {{1}}' }],
    },
  ];
  let graph: FakeGraphApi;

  beforeAll(async () => {
    graph = await startFakeGraphApi({ templates: seed });
  });
  afterAll(() => graph.close());
  beforeEach(() => graph.reset());

  function call(path: string, init: RequestInit = {}, token = graph.accessToken) {
    return fetch(`${graph.baseUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...init.headers },
    });
  }

  async function errorOf(response: Response) {
    return ((await response.json()) as { error: Record<string, unknown> }).error;
  }

  it('answers a route it does not know with 100/33', async () => {
    const response = await call(`/v25.0/${graph.phoneNumberId}/no_such_edge`);
    expect(response.status).toBe(400);
    const error = await errorOf(response);
    expect(error).toMatchObject({ code: 100, error_subcode: 33, type: 'GraphMethodException' });
    expect(error.message).toMatch(/^Unsupported get request\. Object with ID '100000000000001'/);
    expect(error.fbtrace_id).toEqual(expect.any(String));
  });

  it('answers an object id it does not hold with 100/33', async () => {
    const response = await call('/v25.0/999/no_such_edge', { method: 'POST' });
    expect(await errorOf(response)).toMatchObject({
      code: 100,
      error_subcode: 33,
      message: expect.stringContaining("Object with ID '999'"),
    });
  });

  it('answers a path without a version segment with 100/33', async () => {
    const response = await call(`/${graph.phoneNumberId}`);
    expect(await errorOf(response)).toMatchObject({ code: 100, error_subcode: 33 });
  });

  it('rejects a wrong or missing token with 190 and still logs the request', async () => {
    const wrong = await call(`/v25.0/${graph.phoneNumberId}`, {}, 'wrong');
    expect(wrong.status).toBe(401);
    expect(await errorOf(wrong)).toMatchObject({ code: 190, type: 'OAuthException' });

    const missing = await fetch(`${graph.baseUrl}/v25.0/${graph.phoneNumberId}`);
    expect((await errorOf(missing)).code).toBe(190);
    expect(graph.requests).toHaveLength(2);
  });

  it('uses each queued failure for exactly one request, in order', async () => {
    graph.failNext({ kind: 'meta-error', status: 429, code: 4, retryAfterSeconds: 3 });
    graph.failNext({ kind: 'gateway-error', status: 502 });

    const first = await call('/v25.0/1/anything');
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('3');
    expect((await errorOf(first)).code).toBe(4);

    const second = await call('/v25.0/1/anything');
    expect(second.status).toBe(502);
    expect(await second.text()).toContain('Bad gateway');

    const third = await call('/v25.0/1/anything');
    expect((await errorOf(third)).error_subcode).toBe(33);
    expect(graph.requests).toHaveLength(3);
  });

  it('answers a queued failure before checking the token', async () => {
    graph.failNext({ kind: 'meta-error', status: 400, code: 131000, details: 'try later' });
    const response = await call('/v25.0/1', {}, 'wrong');
    expect(await errorOf(response)).toMatchObject({
      code: 131000,
      error_data: { details: 'try later' },
    });
  });

  it('drops the connection when asked', async () => {
    graph.failNext({ kind: 'drop-connection' });
    await expect(call('/v25.0/1')).rejects.toThrow();
    expect(graph.requests).toHaveLength(1);
  });

  it('logs the method, path, query, headers and JSON body of every request', async () => {
    await call(`/v25.0/${graph.businessAccountId}/no_such_edge?limit=2&name=a%20b`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(graph.requests[0]).toMatchObject({
      method: 'POST',
      path: '/v25.0/200000000000001/no_such_edge',
      query: { limit: '2', name: 'a b' },
      headers: { authorization: `Bearer ${graph.accessToken}` },
      body: { a: 1 },
    });
  });

  it('logs a multipart body as FormData with the file bytes intact', async () => {
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('file', new Blob([new Uint8Array([1, 2, 250])], { type: 'image/png' }), 'a.png');
    await call(`/v25.0/${graph.phoneNumberId}/no_such_edge`, { method: 'POST', body: form });

    const body = graph.requests[0]?.body;
    expect(body).toBeInstanceOf(FormData);
    expect((body as FormData).get('messaging_product')).toBe('whatsapp');
    const file = (body as FormData).get('file') as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 250]));
  });

  it('starts with the seeded templates, copied, and restores them on reset', async () => {
    // Meta returns two boolean flags on every template; the fake fills them in as false.
    const held = seed.map((t) => ({
      ...t,
      disable_ios_autofill: false,
      is_primary_device_delivery_only: false,
    }));
    expect(graph.templates).toEqual(held);
    expect(graph.templates[0]).not.toBe(seed[0]);

    (graph.templates as FakeStoredTemplate[]).length = 0;
    await call('/v25.0/1');
    graph.reset();
    expect(graph.templates).toEqual(held);
    expect(graph.requests).toEqual([]);
    expect(graph.accepted).toEqual([]);
    expect(graph.readReceipts).toEqual([]);
    expect(graph.media.size).toBe(0);
  });
});

describe('startFakeGraphApi options', () => {
  it('owns the default phone number and business account', async () => {
    const graph = await startFakeGraphApi();
    try {
      expect(graph).toMatchObject({
        accessToken: 'test-access-token',
        phoneNumberId: '100000000000001',
        businessAccountId: '200000000000001',
        templates: [],
      });
      expect(graph.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await graph.close();
    }
  });

  it('takes its ids and token from the options', async () => {
    const graph = await startFakeGraphApi({
      accessToken: 'other-token',
      phoneNumberId: '111',
      businessAccountId: '222',
    });
    try {
      expect(graph).toMatchObject({
        accessToken: 'other-token',
        phoneNumberId: '111',
        businessAccountId: '222',
      });
    } finally {
      await graph.close();
    }
  });

  it('answers phone number and profile reads from the seeds, and shows the live records', async () => {
    const graph = await startFakeGraphApi({
      phoneNumber: { quality_rating: 'RED', status: 'CONNECTED' },
      businessProfile: { about: 'Seeded about', websites: ['https://example.com'] },
    });
    try {
      const wa = new CloudApiClient({
        accessToken: graph.accessToken,
        phoneNumberId: graph.phoneNumberId,
        baseUrl: graph.baseUrl,
      });
      expect(await wa.phoneNumber.get({ fields: ['quality_rating', 'status'] })).toEqual({
        id: graph.phoneNumberId,
        quality_rating: 'RED',
        status: 'CONNECTED',
      });
      expect(await wa.businessProfile.get({ fields: ['about', 'websites', 'vertical'] })).toEqual({
        messaging_product: 'whatsapp',
        about: 'Seeded about',
        websites: ['https://example.com'],
        vertical: 'OTHER',
      });
      expect(graph.phoneNumber).toMatchObject({ quality_rating: 'RED' });

      await wa.businessProfile.update({ about: 'Changed' });
      expect(graph.businessProfile).toMatchObject({
        about: 'Changed',
        websites: ['https://example.com'],
      });

      graph.reset();
      expect(graph.businessProfile).toMatchObject({ about: 'Seeded about' });
    } finally {
      await graph.close();
    }
  });

  it('starts with the default phone number and profile records without seeds', async () => {
    const graph = await startFakeGraphApi();
    try {
      expect(graph.phoneNumber).toEqual({
        id: '100000000000001',
        display_phone_number: '+1 555-000-0000',
        verified_name: 'Myna Test',
        quality_rating: 'GREEN',
        code_verification_status: 'NOT_VERIFIED',
        throughput: { level: 'STANDARD' },
        whatsapp_business_manager_messaging_limit: 'TIER_250',
      });
      expect(graph.businessProfile).toEqual({
        messaging_product: 'whatsapp',
        about: 'Myna test number',
        vertical: 'OTHER',
      });
    } finally {
      await graph.close();
    }
  });

  it.each([0, -1, 1.5])('refuses a templatePageSize of %s', async (size) => {
    await expect(startFakeGraphApi({ templatePageSize: size })).rejects.toThrow(RangeError);
  });
});

describe('fake Graph API failures aimed at a request', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;
  const recipients = Array.from({ length: 10 }, (_, i) => `1555000${String(i).padStart(4, '0')}`);
  const target = recipients[6] ?? '';
  const sentTo =
    (to: string) =>
    (request: RecordedRequest): boolean =>
      (request.body as { to?: unknown } | undefined)?.to === to;

  beforeAll(async () => {
    graph = await startFakeGraphApi();
    wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: false,
    });
  });
  afterAll(() => graph.close());
  beforeEach(() => graph.reset());

  const sendAll = () =>
    Promise.allSettled(recipients.map((to) => wa.messages.sendText({ to, body: 'Hi' })));

  it('fails only the request the predicate picks, among concurrent sends', async () => {
    graph.failNext({ kind: 'meta-error', status: 400, code: 131026 }, { when: sentTo(target) });

    const results = await sendAll();

    const rejected = results.flatMap((r, i) =>
      r.status === 'rejected' ? [{ index: i, reason: r.reason as unknown }] : [],
    );
    expect(rejected).toEqual([
      { index: recipients.indexOf(target), reason: expect.any(RecipientError) },
    ]);
    expect(rejected[0]?.reason).toMatchObject({ code: 131026 });
    const accepted = graph.accepted.map((m) => (m.payload as { to: string }).to);
    expect(accepted.sort()).toEqual(recipients.filter((to) => to !== target).sort());
  });

  it('fails the next matching requests as many times as asked', async () => {
    graph.failNext(
      { kind: 'meta-error', status: 400, code: 131026 },
      { when: sentTo(target), times: 2 },
    );

    await sendAll();
    await sendAll();
    await sendAll();

    const toTarget = graph.requests.filter(sentTo(target));
    expect(toTarget).toHaveLength(3);
    const acceptedForTarget = graph.accepted.filter(
      (m) => (m.payload as { to: string }).to === target,
    );
    expect(acceptedForTarget).toHaveLength(1);
    expect(graph.accepted).toHaveLength(recipients.length * 3 - 2);
  });

  it('keeps an aimed failure queued until a matching request arrives', async () => {
    graph.failNext({ kind: 'drop-connection' }, { when: sentTo(target) });
    await wa.messages.sendText({ to: recipients[0] ?? '', body: 'Hi' });
    await expect(wa.messages.sendText({ to: target, body: 'Hi' })).rejects.toBeInstanceOf(
      NetworkError,
    );
    await wa.messages.sendText({ to: target, body: 'Hi' });
    expect(graph.accepted).toHaveLength(2);
  });

  it('counts a repeated untargeted failure against any request', async () => {
    graph.failNext({ kind: 'gateway-error', status: 502 }, { times: 2 });
    const results = await Promise.allSettled([
      wa.messages.sendText({ to: recipients[0] ?? '', body: 'Hi' }),
      wa.messages.sendText({ to: recipients[1] ?? '', body: 'Hi' }),
      wa.messages.sendText({ to: recipients[2] ?? '', body: 'Hi' }),
    ]);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(2);
    expect(graph.accepted).toHaveLength(1);
  });

  it('drops queued aimed failures on reset', async () => {
    graph.failNext({ kind: 'drop-connection' }, { when: sentTo(target), times: 3 });
    graph.reset();
    await wa.messages.sendText({ to: target, body: 'Hi' });
    expect(graph.accepted).toHaveLength(1);
  });

  it.each([0, -1, 1.5])('refuses times of %s', (times) => {
    expect(() => graph.failNext({ kind: 'drop-connection' }, { times })).toThrow(RangeError);
  });
});
