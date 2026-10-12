import { describe, expect, it, vi } from 'vitest';
import {
  computeSignature,
  type DedupeStore,
  MemoryDedupeStore,
  WEBHOOK_DEFAULTS,
  type WebhookErrorContext,
  type WebhookEvent,
  type WebhookRequest,
  WebhookRouter,
  type WebhookRouterOptions,
} from '../src/index.js';

const SECRET = 'test-app-secret';
const WABA = '200000000000001';
const USER = '15550001111';
const METADATA = { display_phone_number: '15550000000', phone_number_id: '100000000000001' };

function envelope(changes: ReadonlyArray<unknown>, time?: number) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: WABA, ...(time === undefined ? {} : { time }), changes }],
  };
}

function messages(value: Record<string, unknown>) {
  return {
    field: 'messages',
    value: { messaging_product: 'whatsapp', metadata: METADATA, ...value },
  };
}

function text(id: string) {
  return { from: USER, id, timestamp: '1790000000', type: 'text', text: { body: 'Hello' } };
}

function status(id: string, value: string) {
  return { id, status: value, timestamp: '1790000001', recipient_id: USER };
}

function templateStatus(event: string, time: number) {
  return envelope(
    [
      {
        field: 'message_template_status_update',
        value: { event, message_template_id: 400000000000001, reason: 'NONE' },
      },
    ],
    time,
  );
}

function post(payload: unknown): WebhookRequest {
  const rawBody = new TextEncoder().encode(JSON.stringify(payload));
  return {
    method: 'POST',
    headers: { 'x-hub-signature-256': computeSignature(rawBody, SECRET) },
    rawBody,
  };
}

/** A router recording every dispatched event (as name and key) and every onError call. */
function setup(options: Partial<WebhookRouterOptions> = {}) {
  const errors: Array<{ error: unknown; context: WebhookErrorContext }> = [];
  const router = new WebhookRouter({
    appSecret: SECRET,
    verifyToken: 'test-verify-token',
    onError: (error, context) => {
      errors.push({ error, context });
    },
    ...options,
  });
  const seen: string[] = [];
  router.on('*', (event: WebhookEvent) => {
    seen.push(event.key === undefined ? event.name : `${event.name} ${event.key}`);
  });
  return { router, errors, seen };
}

/** A store whose `claim` fails on the given call, and that records claims and releases. */
function failingStore(failOn: number, mode: 'reject' | 'throw' = 'reject') {
  const calls: string[] = [];
  const failure = new Error('store unavailable');
  let claims = 0;
  const store: DedupeStore = {
    claim: (key) => {
      claims += 1;
      calls.push(`claim ${key}`);
      if (claims === failOn) {
        if (mode === 'throw') throw failure;
        return Promise.reject(failure);
      }
      return Promise.resolve(true);
    },
    release: async (key) => {
      calls.push(`release ${key}`);
    },
  };
  return { store, calls, failure };
}

const MIXED = envelope([
  messages({
    messages: [text('wamid.1'), text('wamid.2')],
    statuses: [status('wamid.out', 'delivered')],
  }),
]);

describe('deduplication of redeliveries', () => {
  it('runs each handler once per event when the same signed payload arrives twice', async () => {
    const { router, seen } = setup();
    const first = await router.handle(post(MIXED));
    const second = await router.handle(post(MIXED));
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(seen).toEqual([
      'message.text message:wamid.1',
      'message.text message:wamid.2',
      'status.delivered status:wamid.out:delivered',
    ]);
    expect(await router.dispatch(MIXED)).toMatchObject({ events: 3, dispatched: 0, duplicates: 3 });
  });

  it('drops an event redelivered inside a different batch, and dispatches the new one beside it', async () => {
    const { router, seen } = setup();
    await router.handle(
      post(envelope([messages({ statuses: [status('wamid.out', 'delivered')] })])),
    );
    await router.handle(
      post(
        envelope([
          messages({ messages: [text('wamid.new')] }),
          messages({ statuses: [status('wamid.out', 'delivered')] }),
        ]),
      ),
    );
    expect(seen).toEqual([
      'status.delivered status:wamid.out:delivered',
      'message.text message:wamid.new',
    ]);
  });

  it('dispatches delivered and read for one message, and the same status twice once', async () => {
    const { router, seen } = setup();
    await router.handle(
      post(envelope([messages({ statuses: [status('wamid.out', 'delivered')] })])),
    );
    await router.handle(post(envelope([messages({ statuses: [status('wamid.out', 'read')] })])));
    await router.handle(post(envelope([messages({ statuses: [status('wamid.out', 'read')] })])));
    expect(seen).toEqual([
      'status.delivered status:wamid.out:delivered',
      'status.read status:wamid.out:read',
    ]);
  });

  it('dispatches a template that is approved, paused and approved again, and drops a repeat with the same time', async () => {
    const { router, seen } = setup();
    for (const [event, time] of [
      ['APPROVED', 1790000100],
      ['PAUSED', 1790000200],
      ['APPROVED', 1790000300],
      ['APPROVED', 1790000300],
    ] as const) {
      await router.handle(post(templateStatus(event, time)));
    }
    expect(seen).toEqual([
      'template.status template.status:400000000000001:APPROVED:1790000100',
      'template.status template.status:400000000000001:PAUSED:1790000200',
      'template.status template.status:400000000000001:APPROVED:1790000300',
    ]);
  });

  it('dispatches events without a stable key on every delivery', async () => {
    const store = vi.spyOn(MemoryDedupeStore.prototype, 'claim');
    const { router, seen } = setup();
    const payload = envelope([
      messages({ errors: [{ code: 131000 }] }),
      { field: 'flows', value: { event: 'FLOW_STATUS_CHANGE', flow_id: '1' } },
    ]);
    await router.handle(post(payload));
    await router.handle(post(payload));
    expect(seen).toEqual(['platform.error', 'change.unknown', 'platform.error', 'change.unknown']);
    expect(store).not.toHaveBeenCalled();
    store.mockRestore();
  });

  it('dispatches two identical keys inside one payload once', async () => {
    const { router, seen } = setup();
    await router.handle(
      post(envelope([messages({ messages: [text('wamid.1'), text('wamid.1')] })])),
    );
    expect(seen).toEqual(['message.text message:wamid.1']);
  });

  it('dispatches a username status change once, and its next status beside it', async () => {
    const { router, seen } = setup();
    const username = (status: string, time: number) =>
      envelope(
        [
          {
            field: 'business_username_updates',
            value: {
              display_phone_number: '15550000000',
              ...(status === 'deleted' ? {} : { username: 'myna.shop' }),
              status,
            },
          },
        ],
        time,
      );
    await router.handle(post(username('reserved', 1790000100)));
    await router.handle(post(username('reserved', 1790000100)));
    await router.handle(post(username('approved', 1790000200)));
    await router.handle(post(username('deleted', 1790000300)));
    await router.handle(post(username('deleted', 1790000300)));
    expect(seen).toEqual([
      `phone_number.username phone_number.username:${WABA}:15550000000:reserved:myna.shop:1790000100`,
      `phone_number.username phone_number.username:${WABA}:15550000000:approved:myna.shop:1790000200`,
      `phone_number.username phone_number.username:${WABA}:15550000000:deleted::1790000300`,
    ]);
  });

  it('claims each key for dedupeTtlSeconds, 24 hours by default', async () => {
    const ttls: number[] = [];
    const store: DedupeStore = {
      claim: async (_key, ttl) => {
        ttls.push(ttl);
        return true;
      },
      release: async () => {},
    };
    await setup({ dedupe: store }).router.handle(post(MIXED));
    await setup({ dedupe: store, dedupeTtlSeconds: 604_800 }).router.handle(post(MIXED));
    expect(ttls).toEqual([
      WEBHOOK_DEFAULTS.dedupeTtlSeconds,
      WEBHOOK_DEFAULTS.dedupeTtlSeconds,
      WEBHOOK_DEFAULTS.dedupeTtlSeconds,
      604_800,
      604_800,
      604_800,
    ]);
  });

  it('dispatches every delivery with dedupe: false', async () => {
    const { router, seen } = setup({ dedupe: false });
    await router.handle(post(MIXED));
    await router.handle(post(MIXED));
    expect(seen).toHaveLength(6);
    expect(await router.dispatch(MIXED)).toMatchObject({ dispatched: 3, duplicates: 0 });
  });

  it('deduplicates with its own memory store by default', async () => {
    const { router, seen } = setup();
    const other = setup();
    await router.handle(post(MIXED));
    await other.router.handle(post(MIXED));
    await router.handle(post(MIXED));
    expect(seen).toHaveLength(3);
    expect(other.seen).toHaveLength(3);
  });

  it('accepts a store that answers with any truthy or falsy value', async () => {
    let first = true;
    const store = {
      claim: async () => {
        const answer = first ? 'OK' : null;
        first = false;
        return answer as unknown as boolean;
      },
      release: async () => {},
    };
    const { router, seen } = setup({ dedupe: store });
    await router.handle(post(MIXED));
    expect(seen).toEqual(['message.text message:wamid.1']);
  });
});

describe('deduplication without the phone number', () => {
  const USER_ID = 'US.4821093716550274';

  it('drops a message redelivered without its phone number', async () => {
    const { router, seen } = setup();
    const withPhone = { ...text('wamid.u1'), from_user_id: USER_ID };
    const { from: _from, ...withoutPhone } = withPhone;
    await router.handle(post(envelope([messages({ messages: [withPhone] })])));
    await router.handle(post(envelope([messages({ messages: [withoutPhone] })])));
    expect(seen).toEqual(['message.text message:wamid.u1']);
  });

  it('drops a status redelivered without its recipient_id', async () => {
    const { router, seen } = setup();
    const withPhone = { ...status('wamid.out', 'delivered'), recipient_user_id: USER_ID };
    const { recipient_id: _recipientId, ...withoutPhone } = withPhone;
    await router.handle(post(envelope([messages({ statuses: [withPhone] })])));
    await router.handle(post(envelope([messages({ statuses: [withoutPhone] })])));
    expect(seen).toEqual(['status.delivered status:wamid.out:delivered']);
  });

  it('drops a preference change redelivered without its wa_id', async () => {
    const { router, seen } = setup();
    const item = {
      user_id: USER_ID,
      category: 'marketing_messages',
      value: 'stop',
      timestamp: 1790000300,
    };
    const preferences = (items: ReadonlyArray<unknown>) =>
      envelope([
        {
          field: 'user_preferences',
          value: { messaging_product: 'whatsapp', metadata: METADATA, user_preferences: items },
        },
      ]);
    await router.handle(post(preferences([{ ...item, wa_id: USER }])));
    await router.handle(post(preferences([item])));
    expect(seen).toEqual([
      `user.preference user.preference:${USER_ID}:marketing_messages:stop:1790000300`,
    ]);
  });
});

describe('a failing dedupe store', () => {
  it.each(['reject', 'throw'] as const)(
    'lets every event through by default and reports the failure when claim %ss',
    async (mode) => {
      const { store, failure } = failingStore(2, mode);
      const { router, seen, errors } = setup({ dedupe: store });
      const response = await router.handle(post(MIXED));
      expect(response.status).toBe(200);
      expect(seen).toEqual([
        'message.text message:wamid.1',
        'message.text message:wamid.2',
        'status.delivered status:wamid.out:delivered',
      ]);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.error).toBe(failure);
      expect(errors[0]?.context.phase).toBe('dedupe');
      expect(errors[0]?.context.event).toMatchObject({ key: 'message:wamid.2' });
    },
  );

  it.each(['reject', 'throw'] as const)(
    'answers 503, runs no handler and releases the earlier claims when it fails closed and claim %ss',
    async (mode) => {
      const { store, calls, failure } = failingStore(2, mode);
      const { router, seen, errors } = setup({ dedupe: store, dedupeFailure: 'closed' });
      const response = await router.handle(post(MIXED));
      expect(response.status).toBe(503);
      expect(response.body).toBe('Service Unavailable');
      expect(seen).toEqual([]);
      expect(calls).toEqual([
        'claim message:wamid.1',
        'claim message:wamid.2',
        'release message:wamid.1',
      ]);
      expect(errors.map(({ error, context }) => [error, context.phase])).toEqual([
        [failure, 'dedupe'],
      ]);
    },
  );

  it('still answers 503 when releasing a claim fails, and reports that too', async () => {
    const releaseFailure = new Error('release failed');
    let claims = 0;
    const store: DedupeStore = {
      claim: async () => {
        claims += 1;
        if (claims === 3) throw new Error('store unavailable');
        return true;
      },
      release: async (key) => {
        if (key === 'message:wamid.1') throw releaseFailure;
      },
    };
    const { router, seen, errors } = setup({ dedupe: store, dedupeFailure: 'closed' });
    expect((await router.handle(post(MIXED))).status).toBe(503);
    expect(seen).toEqual([]);
    expect(errors.map(({ context }) => context.phase)).toEqual(['dedupe', 'dedupe']);
    expect(errors[1]?.error).toBe(releaseFailure);
  });

  it('lets a redelivery through once a fail-closed store is back', async () => {
    let down = true;
    const inner = new MemoryDedupeStore();
    const store: DedupeStore = {
      claim: (key, ttl) => (down ? Promise.reject(new Error('down')) : inner.claim(key, ttl)),
      release: (key) => inner.release(key),
    };
    const { router, seen } = setup({ dedupe: store, dedupeFailure: 'closed' });
    expect((await router.handle(post(MIXED))).status).toBe(503);
    down = false;
    expect((await router.handle(post(MIXED))).status).toBe(200);
    expect(seen).toHaveLength(3);
  });
});
