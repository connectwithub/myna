import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  InboundMessageSchema,
  MessageStatusSchema,
  type WebhookPayload,
  WebhookPayloadSchema,
} from '@mynakit/cloud-api';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { UserIdentity } from '../src/events/identity.js';
import { WEBHOOK_EVENT_NAMES } from '../src/events/names.js';
import { toWebhookEvents } from '../src/events/split.js';
import type { WebhookEvent, WebhookEventName } from '../src/events/types.js';
import type { WebhookRouter } from '../src/router/router.js';
import type { WebhookRequest, WebhookResponse } from '../src/router/types.js';
import { computeSignature, verifySignature } from '../src/signature.js';
import { sampleUserId } from '../src/simulator/builders/context.js';
import { deliveryProblem, isLoopbackHostname } from '../src/simulator/deliver.js';
import { WebhookSimulator } from '../src/simulator/simulator.js';
import type { BuildInput, SimulatorOptions } from '../src/simulator/types.js';

const SECRET = 'simulator-test-secret';
const NOW = new Date('2026-10-01T12:00:00.000Z');
const NOW_SECONDS = String(NOW.getTime() / 1000);

function simulator(options: Partial<SimulatorOptions> = {}): WebhookSimulator {
  return new WebhookSimulator({ appSecret: SECRET, now: () => NOW, ...options });
}

/** A header's single value from either header form a request may carry. */
function header(headers: WebhookRequest['headers'], name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const value = headers[name];
  return typeof value === 'string' ? value : value?.[0];
}

/**
 * Stands in for a router: answers 401 to a bad signature, otherwise splits the
 * body into events, records them and answers 200.
 */
function standInRouter(appSecret: string = SECRET) {
  const events: WebhookEvent[] = [];
  const requests: WebhookRequest[] = [];
  const router = {
    async handle(request: WebhookRequest): Promise<WebhookResponse> {
      requests.push(request);
      const body = request.rawBody ?? new Uint8Array();
      const check = verifySignature(
        body,
        header(request.headers, 'x-hub-signature-256'),
        appSecret,
      );
      if (!check.ok) return { status: 401, headers: {}, body: check.reason };
      events.push(...toWebhookEvents(JSON.parse(new TextDecoder().decode(body))).events);
      return { status: 200, headers: {}, body: '' };
    },
  };
  return { router: router as unknown as WebhookRouter, events, requests };
}

/** The single item of a payload's single change: a message, a status, an error or the value. */
function itemOf(payload: WebhookPayload): Record<string, unknown> {
  const value = payload.entry[0]?.changes[0]?.value as Record<string, unknown>;
  for (const key of ['messages', 'statuses', 'errors', 'user_preferences']) {
    const items = value[key];
    if (Array.isArray(items)) return items[0] as Record<string, unknown>;
  }
  return value;
}

function changeValue(payload: WebhookPayload): Record<string, unknown> {
  return payload.entry[0]?.changes[0]?.value as Record<string, unknown>;
}

/** The `user` of a payload's first event, for the events that name one. */
function firstUser(payload: WebhookPayload): UserIdentity | undefined {
  const [event] = toWebhookEvents(payload).events;
  return event !== undefined && 'user' in event ? event.user : undefined;
}

const MESSAGE_NAMES = WEBHOOK_EVENT_NAMES.filter((name) => name.startsWith('message.'));
const STATUS_NAMES = WEBHOOK_EVENT_NAMES.filter((name) => name.startsWith('status.'));

describe('WebhookSimulator', () => {
  it('requires an app secret', () => {
    expect(() => new WebhookSimulator({ appSecret: '' })).toThrow(/appSecret/);
    expect(() => new WebhookSimulator({} as SimulatorOptions)).toThrow(/appSecret/);
  });

  it('refuses an event name it does not know', () => {
    expect(() => simulator().build('message.nope' as WebhookEventName)).toThrow(/message\.nope/);
  });
});

describe('WebhookSimulator.build', () => {
  it('has a builder for every event name', () => {
    expect(WEBHOOK_EVENT_NAMES).toHaveLength(36);
    for (const name of WEBHOOK_EVENT_NAMES) expect(() => simulator().build(name)).not.toThrow();
  });

  it.each(WEBHOOK_EVENT_NAMES)(
    'builds %s as one valid payload holding one event of that name',
    async (name) => {
      const sim = simulator();
      const payload = sim.build(name);

      const parsed = WebhookPayloadSchema.safeParse(payload);
      expect(parsed.success).toBe(true);
      expect(parsed.data).toStrictEqual(payload);
      expect(JSON.parse(JSON.stringify(payload))).toStrictEqual(payload);

      expect(payload.object).toBe('whatsapp_business_account');
      expect(payload.entry).toHaveLength(1);
      expect(payload.entry[0]?.id).toBe('200000000000001');
      expect(payload.entry[0]?.changes).toHaveLength(1);

      const { events, issues } = toWebhookEvents(payload);
      expect(issues).toEqual([]);
      expect(events.map((event) => event.name)).toEqual([name]);

      const { router, events: received } = standInRouter();
      const result = await sim.deliver(router, payload);
      expect(result).toEqual({ status: 200, body: '', payload });
      expect(received.map((event) => event.name)).toEqual([name]);
    },
  );

  it('puts message and status items in the shapes the item schemas accept', () => {
    for (const name of MESSAGE_NAMES) {
      expect(InboundMessageSchema.safeParse(itemOf(simulator().build(name))).success).toBe(true);
    }
    for (const name of STATUS_NAMES) {
      expect(MessageStatusSchema.safeParse(itemOf(simulator().build(name))).success).toBe(true);
    }
  });

  it('stamps entry.time on every field but messages and user_preferences, as Meta does', () => {
    for (const name of WEBHOOK_EVENT_NAMES) {
      const payload = simulator().build(name);
      const field = payload.entry[0]?.changes[0]?.field;
      const time = payload.entry[0]?.time;
      if (field === 'messages' || field === 'user_preferences') expect(time).toBeUndefined();
      else expect(time).toBe(Number(NOW_SECONDS));
    }
  });

  it('writes numbers as digits without a plus, and timestamps as strings of Unix seconds', () => {
    const digits = /^\d+$/;
    for (const name of [...MESSAGE_NAMES, ...STATUS_NAMES, 'platform.error'] as const) {
      const payload = simulator().build(name);
      const value = changeValue(payload);
      const metadata = value.metadata as Record<string, string>;
      expect(metadata).toEqual({
        display_phone_number: '15550000000',
        phone_number_id: '100000000000001',
      });
      expect(metadata.display_phone_number).toMatch(digits);
      expect(value.messaging_product).toBe('whatsapp');
      for (const contact of (value.contacts as Array<{ wa_id: string }> | undefined) ?? []) {
        expect(contact.wa_id).toMatch(digits);
      }
      const item = itemOf(payload);
      if (name.startsWith('message.')) {
        expect(item.from).toMatch(digits);
        expect(item.timestamp).toBe(NOW_SECONDS);
      }
      if (name.startsWith('status.')) {
        expect(item.recipient_id).toMatch(digits);
        expect(item.timestamp).toBe(NOW_SECONDS);
      }
    }
  });

  it('lists the sender with a profile name in contacts, except for system messages', () => {
    const text = changeValue(simulator().build('message.text'));
    expect(text.contacts).toEqual([
      {
        profile: { name: 'Test User' },
        wa_id: '15550001111',
        user_id: sampleUserId('15550001111'),
      },
    ]);
    expect(changeValue(simulator().build('message.system')).contacts).toBeUndefined();
  });

  it('gives every message and status a wamid unique within the simulator', () => {
    const sim = simulator();
    const ids = [...MESSAGE_NAMES, ...STATUS_NAMES].map((name) => itemOf(sim.build(name)).id);
    for (const id of ids) expect(id).toMatch(/^wamid\.[A-Za-z0-9_-]+$/);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is deterministic for a fixed clock and fresh for another', () => {
    const run = (sim: WebhookSimulator) => WEBHOOK_EVENT_NAMES.map((name) => sim.build(name));
    expect(run(simulator())).toStrictEqual(run(simulator()));
    const later = simulator({ now: () => new Date(NOW.getTime() + 1) });
    expect(itemOf(later.build('message.text')).id).not.toBe(
      itemOf(simulator().build('message.text')).id,
    );
  });

  it('prices sent and delivered as a service reply, and nothing else', () => {
    const service = {
      billable: false,
      pricing_model: 'PMP',
      type: 'free_customer_service',
      category: 'service',
    };
    expect(itemOf(simulator().build('status.sent')).pricing).toEqual(service);
    expect(itemOf(simulator().build('status.delivered')).pricing).toEqual(service);
    for (const name of [
      'status.read',
      'status.played',
      'status.failed',
      'status.deleted',
    ] as const) {
      expect(itemOf(simulator().build(name))).not.toHaveProperty('pricing');
    }
    for (const name of STATUS_NAMES) {
      expect(itemOf(simulator().build(name))).not.toHaveProperty('conversation');
    }
  });

  it('sets pricing and conversation as given, and drops pricing for null', () => {
    const pricing = { billable: true, pricing_model: 'PMP', type: 'regular', category: 'utility' };
    const conversation = { id: 'c1', origin: { type: 'utility' } };
    const read = itemOf(simulator().build('status.read', { pricing, conversation }));
    expect(read.pricing).toEqual(pricing);
    expect(read.conversation).toEqual(conversation);
    expect(itemOf(simulator().build('status.sent', { pricing: null }))).not.toHaveProperty(
      'pricing',
    );
  });

  it("gives a failed status Meta's error text for the code", () => {
    const failed = itemOf(simulator().build('status.failed', { code: 131026 }));
    expect(failed.errors).toEqual([
      {
        code: 131026,
        title: 'Message undeliverable',
        message: 'Message undeliverable',
        error_data: { details: expect.stringContaining('Unable to deliver message') },
        href: expect.any(String),
      },
    ]);
    for (const code of [131047, 131049, 131050, 131051, 131053, 130429, 131000]) {
      const [error] = itemOf(simulator().build('status.failed', { code })).errors as Array<
        Record<string, unknown>
      >;
      expect(error?.title).not.toMatch(/^Error /);
      expect(error?.message).toBe(error?.title);
      expect(error?.error_data).toEqual({ details: expect.stringMatching(/\w/) });
    }
    const [other] = itemOf(simulator().build('status.failed', { code: 132015 })).errors as Array<
      Record<string, unknown>
    >;
    expect(other).toMatchObject({ code: 132015, title: 'Error 132015' });
  });

  it('lets title, message and details override the error text', () => {
    const input = { code: 131047, title: 'T', message: 'M', details: 'D' };
    const expected = { code: 131047, title: 'T', message: 'M', error_data: { details: 'D' } };
    expect(itemOf(simulator().build('platform.error', input))).toMatchObject(expected);
    for (const name of ['status.failed', 'message.unsupported'] as const) {
      expect(itemOf(simulator().build(name, input)).errors).toEqual([
        expect.objectContaining(expected),
      ]);
    }
  });

  it('makes taps on buttons, lists and flows replies to a business message', () => {
    for (const name of [
      'message.button',
      'message.button_reply',
      'message.list_reply',
      'message.flow_reply',
    ] as const) {
      const context = itemOf(simulator().build(name)).context as Record<string, unknown>;
      expect(context.from).toBe('15550000000');
      expect(context.id).toMatch(/^wamid\./);
    }
    expect(itemOf(simulator().build('message.text'))).not.toHaveProperty('context');
  });

  it('writes a flow reply as response_json holding the flow token and the answers', () => {
    const plain = itemOf(simulator().build('message.flow_reply')) as {
      interactive: { nfm_reply: { name: string; response_json: string } };
    };
    expect(plain.interactive.nfm_reply.name).toBe('flow');
    expect(JSON.parse(plain.interactive.nfm_reply.response_json)).toHaveProperty('flow_token');

    const given = itemOf(
      simulator().build('message.flow_reply', { flowToken: 't-1', response: { rating: '4' } }),
    ) as typeof plain;
    expect(JSON.parse(given.interactive.nfm_reply.response_json)).toEqual({
      flow_token: 't-1',
      rating: '4',
    });
  });

  it('escapes nothing in the payload object itself', () => {
    const text = itemOf(simulator().build('message.text', { body: 'Café 😀' })) as {
      text: { body: string };
    };
    expect(text.text.body).toBe('Café 😀');
  });
});

describe('build inputs', () => {
  const common = {
    id: 'wamid.given',
    from: '447700900123',
    profileName: 'Ana',
    timestamp: 1_700_000_000,
    replyTo: 'wamid.earlier',
    forwarded: true,
  };

  it.each(MESSAGE_NAMES)('lets every common input of %s override its default', (name) => {
    const payload = simulator().build(name, common);
    const message = itemOf(payload);
    expect(message).toMatchObject({
      id: 'wamid.given',
      from: '447700900123',
      from_user_id: sampleUserId('447700900123'),
      timestamp: '1700000000',
      context: { from: '15550000000', id: 'wamid.earlier', forwarded: true },
    });
    if (name !== 'message.system') {
      expect(changeValue(payload).contacts).toEqual([
        {
          profile: { name: 'Ana' },
          wa_id: '447700900123',
          user_id: sampleUserId('447700900123'),
        },
      ]);
    }
  });

  it('takes a timestamp as a Date, as seconds or as the string Meta sends', () => {
    const at = (timestamp: Date | number | string) =>
      itemOf(simulator().build('message.text', { timestamp })).timestamp;
    expect(at(new Date('2026-01-01T00:00:00.900Z'))).toBe('1767225600');
    expect(at(1_767_225_600.9)).toBe('1767225600');
    expect(at('1767225600')).toBe('1767225600');
    expect(() => simulator().build('template.status', { time: 'soon' })).toThrow(/time/);
  });

  it.each(STATUS_NAMES)('lets every common input of %s override its default', (name) => {
    const status = itemOf(
      simulator().build(name, {
        messageId: 'wamid.out',
        recipientId: '447700900123',
        callbackData: 'order-17',
        timestamp: '1700000001',
      }),
    );
    expect(status).toMatchObject({
      id: 'wamid.out',
      recipient_id: '447700900123',
      biz_opaque_callback_data: 'order-17',
      timestamp: '1700000001',
    });
    if (name === 'status.failed') expect(status).not.toHaveProperty('recipient_user_id');
    else expect(status.recipient_user_id).toBe(sampleUserId('447700900123'));
  });

  const cases: ReadonlyArray<
    {
      [N in WebhookEventName]: readonly [N, BuildInput[N], Record<string, unknown>];
    }[WebhookEventName]
  > = [
    ['message.text', { body: 'Two please' }, { text: { body: 'Two please' } }],
    [
      'message.image',
      { mediaId: '42', mimeType: 'image/png', caption: 'Front' },
      { image: expect.objectContaining({ id: '42', mime_type: 'image/png', caption: 'Front' }) },
    ],
    [
      'message.video',
      { mediaId: '43', caption: 'Clip' },
      { video: expect.objectContaining({ id: '43', caption: 'Clip' }) },
    ],
    ['message.audio', { voice: false }, { audio: expect.objectContaining({ voice: false }) }],
    [
      'message.document',
      { filename: 'menu.pdf', caption: 'Menu' },
      { document: expect.objectContaining({ filename: 'menu.pdf', caption: 'Menu' }) },
    ],
    [
      'message.sticker',
      { animated: true },
      { sticker: expect.objectContaining({ animated: true }) },
    ],
    [
      'message.reaction',
      { targetMessageId: 'wamid.t', emoji: '🎉' },
      { reaction: { message_id: 'wamid.t', emoji: '🎉' } },
    ],
    [
      'message.location',
      { latitude: 1.5, longitude: 2.5, name: 'Office', address: '1 Main St' },
      { location: { latitude: 1.5, longitude: 2.5, name: 'Office', address: '1 Main St' } },
    ],
    [
      'message.contacts',
      { contacts: [{ name: { formatted_name: 'Bo' } }] },
      { contacts: [{ name: { formatted_name: 'Bo' } }] },
    ],
    [
      'message.button',
      { payload: 'STOP', text: 'Stop promotions' },
      { button: { payload: 'STOP', text: 'Stop promotions' } },
    ],
    [
      'message.button_reply',
      { buttonId: 'b1', title: 'Yes' },
      { interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Yes' } } },
    ],
    [
      'message.list_reply',
      { rowId: 'r1', title: 'Express', description: 'Tomorrow' },
      {
        interactive: {
          type: 'list_reply',
          list_reply: { id: 'r1', title: 'Express', description: 'Tomorrow' },
        },
      },
    ],
    ['message.order', { order: { catalog_id: 'c' } }, { order: { catalog_id: 'c' } }],
    [
      'message.system',
      { system: { type: 'customer_identity_changed' } },
      { system: { type: 'customer_identity_changed' } },
    ],
    [
      'message.edit',
      { originalMessageId: 'wamid.o', message: { type: 'text', text: { body: 'fixed' } } },
      {
        edit: {
          original_message_id: 'wamid.o',
          message: { type: 'text', text: { body: 'fixed' } },
        },
      },
    ],
    [
      'message.revoke',
      { originalMessageId: 'wamid.o' },
      { revoke: { original_message_id: 'wamid.o' } },
    ],
    [
      'message.unsupported',
      { unsupportedType: 'gif', code: 131060 },
      { unsupported: { type: 'gif' }, errors: [expect.objectContaining({ code: 131060 })] },
    ],
    [
      'message.unknown',
      { type: 'ephemeral', fields: { ephemeral: { x: 1 } } },
      { type: 'ephemeral', ephemeral: { x: 1 } },
    ],
    ['status.unknown', { status: 'held' }, { status: 'held' }],
    ['platform.error', { code: 131000 }, { code: 131000, title: 'Something went wrong' }],
    [
      'template.status',
      {
        templateId: '77',
        templateName: 'promo',
        language: 'pt_BR',
        event: 'PAUSED',
        reason: 'LOW_QUALITY',
      },
      {
        message_template_id: '77',
        message_template_name: 'promo',
        message_template_language: 'pt_BR',
        event: 'PAUSED',
        reason: 'LOW_QUALITY',
      },
    ],
    [
      'template.quality',
      { templateId: 78, previousScore: 'YELLOW', newScore: 'RED' },
      { message_template_id: 78, previous_quality_score: 'YELLOW', new_quality_score: 'RED' },
    ],
    [
      'template.category',
      { previousCategory: 'MARKETING', newCategory: 'UTILITY' },
      { previous_category: 'MARKETING', new_category: 'UTILITY' },
    ],
    [
      'template.category',
      { correctCategory: 'UTILITY', newCategory: 'MARKETING', effectiveAt: 1_800_000_000 },
      {
        correct_category: 'UTILITY',
        new_category: 'MARKETING',
        category_update_timestamp: 1_800_000_000,
      },
    ],
    ['account.update', { event: 'ACCOUNT_DELETED' }, { event: 'ACCOUNT_DELETED' }],
    [
      'phone_number.quality',
      { event: 'ONBOARDING', dailyConversationLimit: 'TIER_250' },
      { event: 'ONBOARDING', max_daily_conversations_per_business: 'TIER_250' },
    ],
    [
      'phone_number.name',
      { decision: 'REJECTED', requestedName: 'Shop', rejectionReason: 'NAME_FORMAT_UNACCEPTABLE' },
      {
        decision: 'REJECTED',
        requested_verified_name: 'Shop',
        rejection_reason: 'NAME_FORMAT_UNACCEPTABLE',
      },
    ],
    [
      'phone_number.username',
      { username: 'shop.one', status: 'approved', context: 'revoked' },
      { username: 'shop.one', status: 'approved', context: 'revoked' },
    ],
    [
      'change.unknown',
      { field: 'security', value: { event: 'PIN_CHANGED' } },
      { event: 'PIN_CHANGED' },
    ],
    [
      'user.preference',
      {
        waId: '447700900123',
        category: 'marketing_messages',
        preference: 'resume',
        timestamp: 1_700_000_002,
      },
      {
        wa_id: '447700900123',
        category: 'marketing_messages',
        value: 'resume',
        detail: 'User requested to resume marketing messages',
        timestamp: 1_700_000_002,
      },
    ],
  ];

  it.each(cases)('sets the fields of %s from its input', (name, input, expected) => {
    const sim = simulator();
    const payload = sim.build(name, input as never);
    expect(itemOf(payload)).toMatchObject(expected);
    const { events, issues } = toWebhookEvents(payload);
    expect(issues).toEqual([]);
    expect(events).toHaveLength(1);
  });

  it('sets entry.time from the time input of the other fields', () => {
    for (const name of [
      'template.status',
      'template.quality',
      'template.category',
      'account.update',
      'phone_number.quality',
      'phone_number.name',
      'phone_number.username',
      'change.unknown',
    ] as const) {
      expect(simulator().build(name, { time: 1_700_000_003 }).entry[0]?.time).toBe(1_700_000_003);
    }
  });

  it('sends an approved username by default, and a deleted one without a username', () => {
    const approved = changeValue(simulator().build('phone_number.username'));
    expect(approved).toEqual({
      display_phone_number: expect.any(String),
      username: 'myna.test',
      status: 'approved',
    });
    const deleted = changeValue(
      simulator().build('phone_number.username', { status: 'deleted', username: 'shop.one' }),
    );
    expect(deleted).not.toHaveProperty('username');
    expect(deleted).toMatchObject({ status: 'deleted' });
    expect(deleted).not.toHaveProperty('context');
  });

  it('sends a removed reaction without an emoji', () => {
    const reaction = itemOf(simulator().build('message.reaction', { emoji: null })).reaction;
    expect(reaction).not.toHaveProperty('emoji');
  });

  it('copies inputs, so changing them later does not change the payload', () => {
    const order = { catalog_id: 'c', product_items: [{ quantity: 1 }] };
    const payload = simulator().build('message.order', { order });
    order.product_items[0] = { quantity: 9 };
    expect(itemOf(payload).order).toEqual({ catalog_id: 'c', product_items: [{ quantity: 1 }] });
  });
});

describe('the username form', () => {
  /** A sample business-scoped user id: a country code, a period and 20 digits. */
  const SAMPLE_USER_ID = /^US\.\d{20}$/;

  it.each(MESSAGE_NAMES)(
    'builds %s without the phone number for from: null, naming the sender by user id',
    (name) => {
      const payload = simulator().build(name, { from: null });
      const message = itemOf(payload);
      expect(message).not.toHaveProperty('from');
      expect(message.from_user_id).toMatch(SAMPLE_USER_ID);
      if (name !== 'message.system') {
        expect(changeValue(payload).contacts).toEqual([
          { profile: { name: 'Test User' }, user_id: message.from_user_id },
        ]);
      }
      expect(WebhookPayloadSchema.parse(payload)).toEqual(payload);
      const { events, issues } = toWebhookEvents(payload);
      expect(issues).toEqual([]);
      expect(events).toHaveLength(1);
      expect(events[0]?.name).toBe(name);
      expect(events[0]).toHaveProperty('from', undefined);
      expect(events[0]).toHaveProperty('fromUserId', message.from_user_id);
    },
  );

  it('sends a given user id, next to the phone number or in its place', () => {
    const both = simulator().build('message.text', { fromUserId: 'US.77' });
    expect(itemOf(both)).toMatchObject({ from: '15550001111', from_user_id: 'US.77' });
    expect(changeValue(both).contacts).toEqual([
      { profile: { name: 'Test User' }, wa_id: '15550001111', user_id: 'US.77' },
    ]);
    const hidden = simulator().build('message.text', { from: null, fromUserId: 'US.77' });
    expect(itemOf(hidden)).not.toHaveProperty('from');
    expect(itemOf(hidden).from_user_id).toBe('US.77');
  });

  it.each(STATUS_NAMES)(
    'builds %s without the phone number for recipientId: null, naming the recipient by user id',
    (name) => {
      const payload = simulator().build(name, { messageId: 'wamid.out', recipientId: null });
      const status = itemOf(payload);
      expect(status).not.toHaveProperty('recipient_id');
      expect(status.recipient_user_id).toMatch(SAMPLE_USER_ID);
      expect(WebhookPayloadSchema.parse(payload)).toEqual(payload);
      const [event] = toWebhookEvents(payload).events;
      expect(event?.key).toBe(`status:wamid.out:${status.status}`);
      expect(event).toHaveProperty('recipientId', undefined);
      expect(event).toHaveProperty('recipientUserId', status.recipient_user_id);
    },
  );

  it('builds a preference change without the phone number for waId: null, keyed by user id', () => {
    const payload = simulator().build('user.preference', { waId: null, timestamp: 1_790_000_000 });
    const item = itemOf(payload);
    expect(item).not.toHaveProperty('wa_id');
    expect(item.user_id).toMatch(SAMPLE_USER_ID);
    expect(changeValue(payload).contacts).toEqual([{ user_id: item.user_id }]);
    expect(WebhookPayloadSchema.parse(payload)).toEqual(payload);
    const [event] = toWebhookEvents(payload).events;
    expect(event).toMatchObject({
      name: 'user.preference',
      key: `user.preference:${String(item.user_id)}:marketing_messages:stop:1790000000`,
      userId: item.user_id,
    });
    expect(event).toHaveProperty('waId', undefined);
    const given = simulator().build('user.preference', { waId: null, userId: 'US.77' });
    expect(itemOf(given).user_id).toBe('US.77');
  });

  it('derives one sample user id per user, the same in messages, statuses and preferences', () => {
    const sim = simulator();
    const ids = [
      itemOf(sim.build('message.text', { from: null })).from_user_id,
      itemOf(sim.build('status.read', { recipientId: null })).recipient_user_id,
      itemOf(sim.build('user.preference', { waId: null })).user_id,
    ];
    expect(new Set(ids).size).toBe(1);
    const other = itemOf(simulator({ user: '15550002222' }).build('message.text', { from: null }));
    expect(other.from_user_id).not.toBe(ids[0]);
  });
});

describe('business-scoped user ids', () => {
  const ANA = '447700900123';
  const BEN = '447700900456';
  const PARENT = 'US.ENT.31';
  const SEEN = ['status.sent', 'status.delivered', 'status.read'] as const;
  const UNLISTED = ['status.played', 'status.failed', 'status.deleted', 'status.unknown'] as const;

  it('sends a sample user id next to every phone number, derived from that number', () => {
    const sim = simulator();
    const message = sim.build('message.text', { from: ANA });
    expect(itemOf(message)).toMatchObject({ from: ANA, from_user_id: sampleUserId(ANA) });
    expect(changeValue(message).contacts).toEqual([
      { profile: { name: 'Test User' }, wa_id: ANA, user_id: sampleUserId(ANA) },
    ]);

    const status = sim.build('status.delivered', { recipientId: BEN });
    expect(itemOf(status)).toMatchObject({
      recipient_id: BEN,
      recipient_user_id: sampleUserId(BEN),
    });
    expect(changeValue(status).contacts).toEqual([
      { profile: { name: 'Test User' }, wa_id: BEN, user_id: sampleUserId(BEN) },
    ]);

    const preference = sim.build('user.preference', { waId: ANA });
    expect(itemOf(preference)).toMatchObject({ wa_id: ANA, user_id: sampleUserId(ANA) });
    expect(changeValue(preference).contacts).toEqual([{ wa_id: ANA, user_id: sampleUserId(ANA) }]);

    expect(sampleUserId(ANA)).not.toBe(sampleUserId(BEN));
    expect(sampleUserId(ANA)).toMatch(/^US\.\d{20}$/);
  });

  it('names the default user by its own sample id in messages, statuses and preferences', () => {
    const sim = simulator({ user: BEN });
    expect(itemOf(sim.build('message.text')).from_user_id).toBe(sampleUserId(BEN));
    expect(itemOf(sim.build('status.read')).recipient_user_id).toBe(sampleUserId(BEN));
    expect(itemOf(sim.build('user.preference')).user_id).toBe(sampleUserId(BEN));
  });

  it.each(MESSAGE_NAMES)('builds %s phone-number-only for fromUserId: null', (name) => {
    const payload = simulator().build(name, { from: ANA, fromUserId: null });
    const message = itemOf(payload);
    expect(message.from).toBe(ANA);
    expect(message).not.toHaveProperty('from_user_id');
    if (name !== 'message.system') {
      expect(changeValue(payload).contacts).toEqual([
        { profile: { name: 'Test User' }, wa_id: ANA },
      ]);
    }
    expect(WebhookPayloadSchema.parse(payload)).toEqual(payload);
    const [event] = toWebhookEvents(payload).events;
    expect(event).toMatchObject({ name, user: { key: ANA, phone: ANA, userId: undefined } });
  });

  it.each(STATUS_NAMES)('builds %s phone-number-only for recipientUserId: null', (name) => {
    const payload = simulator().build(name, { recipientId: ANA, recipientUserId: null });
    expect(itemOf(payload).recipient_id).toBe(ANA);
    expect(itemOf(payload)).not.toHaveProperty('recipient_user_id');
    for (const contact of (changeValue(payload).contacts as unknown[] | undefined) ?? []) {
      expect(contact).toEqual({ profile: { name: 'Test User' }, wa_id: ANA });
    }
    expect(WebhookPayloadSchema.parse(payload)).toEqual(payload);
    const [event] = toWebhookEvents(payload).events;
    expect(event).toMatchObject({ name, user: { key: ANA, phone: ANA, userId: undefined } });
  });

  it('builds a preference change phone-number-only for userId: null', () => {
    const payload = simulator().build('user.preference', { waId: ANA, userId: null });
    expect(itemOf(payload).wa_id).toBe(ANA);
    expect(itemOf(payload)).not.toHaveProperty('user_id');
    expect(changeValue(payload).contacts).toEqual([{ wa_id: ANA }]);
    const [event] = toWebhookEvents(payload).events;
    expect(event).toMatchObject({ key: expect.stringContaining(`:${ANA}:`), user: { key: ANA } });
  });

  it('refuses a user named by neither a phone number nor a user id', () => {
    const sim = simulator();
    expect(() => sim.build('message.text', { from: null, fromUserId: null })).toThrow(
      /phone number or a business-scoped user id/,
    );
    expect(() => sim.build('status.read', { recipientId: null, recipientUserId: null })).toThrow(
      /phone number or a business-scoped user id/,
    );
    expect(() => sim.build('user.preference', { waId: null, userId: null })).toThrow(
      /phone number or a business-scoped user id/,
    );
  });

  it('lists the recipient in contacts on sent, delivered and read only', () => {
    for (const name of SEEN) {
      const payload = simulator().build(name, { recipientId: ANA });
      expect(changeValue(payload).contacts).toEqual([
        { profile: { name: 'Test User' }, wa_id: ANA, user_id: sampleUserId(ANA) },
      ]);
      const [event] = toWebhookEvents(payload).events;
      expect(event).toMatchObject({
        contact: { wa_id: ANA, user_id: sampleUserId(ANA) },
        user: { key: sampleUserId(ANA), userId: sampleUserId(ANA), phone: ANA },
      });
    }
    for (const name of UNLISTED) {
      expect(changeValue(simulator().build(name))).not.toHaveProperty('contacts');
    }
  });

  it('leaves the user id out of a failed status of a message sent to a phone number', () => {
    const phone = itemOf(simulator().build('status.failed', { recipientId: ANA }));
    expect(phone.recipient_id).toBe(ANA);
    expect(phone).not.toHaveProperty('recipient_user_id');

    const bsuid = itemOf(simulator().build('status.failed', { recipientId: null }));
    expect(bsuid).not.toHaveProperty('recipient_id');
    expect(bsuid.recipient_user_id).toBe(sampleUserId('15550001111'));

    const given = itemOf(
      simulator().build('status.failed', { recipientId: ANA, recipientUserId: 'US.77' }),
    );
    expect(given).toMatchObject({ recipient_id: ANA, recipient_user_id: 'US.77' });
  });

  it('sends a username and a parent id everywhere Meta does', () => {
    const sim = simulator();
    const message = sim.build('message.image', {
      from: null,
      username: 'ana.k',
      parentUserId: PARENT,
    });
    expect(itemOf(message)).toMatchObject({
      from_user_id: sampleUserId('15550001111'),
      from_parent_user_id: PARENT,
    });
    expect(changeValue(message).contacts).toEqual([
      {
        profile: { name: 'Test User', username: 'ana.k' },
        user_id: sampleUserId('15550001111'),
        parent_user_id: PARENT,
      },
    ]);
    expect(firstUser(message)).toEqual({
      key: sampleUserId('15550001111'),
      userId: sampleUserId('15550001111'),
      parentUserId: PARENT,
      phone: undefined,
      username: 'ana.k',
      profileName: 'Test User',
    });

    for (const name of ['status.delivered', 'status.read'] as const) {
      const status = sim.build(name, { recipientId: ANA, username: 'ana.k', parentUserId: PARENT });
      expect(itemOf(status)).toMatchObject({
        recipient_id: ANA,
        recipient_user_id: sampleUserId(ANA),
        recipient_parent_user_id: PARENT,
      });
      expect(changeValue(status).contacts).toEqual([
        {
          profile: { name: 'Test User', username: 'ana.k' },
          wa_id: ANA,
          user_id: sampleUserId(ANA),
          parent_user_id: PARENT,
        },
      ]);
      expect(firstUser(status)).toMatchObject({
        key: sampleUserId(ANA),
        parentUserId: PARENT,
        username: 'ana.k',
      });
    }

    const sent = sim.build('status.sent', { parentUserId: PARENT });
    expect(changeValue(sent).contacts).toEqual([
      expect.objectContaining({ profile: { name: 'Test User' }, parent_user_id: PARENT }),
    ]);
    const failed = sim.build('status.failed', { recipientId: null, parentUserId: PARENT });
    expect(itemOf(failed).recipient_parent_user_id).toBe(PARENT);

    const preference = sim.build('user.preference', { username: 'ana.k', parentUserId: PARENT });
    expect(itemOf(preference)).toMatchObject({ parent_user_id: PARENT });
    expect(changeValue(preference).contacts).toEqual([
      {
        profile: { username: 'ana.k' },
        wa_id: '15550001111',
        user_id: sampleUserId('15550001111'),
        parent_user_id: PARENT,
      },
    ]);
    expect(firstUser(preference)).toMatchObject({
      parentUserId: PARENT,
      username: 'ana.k',
    });
  });

  it('reports a number change with the new and previous user ids', () => {
    const payload = simulator().build('message.system', { from: ANA, profileName: 'Ana' });
    const message = itemOf(payload);
    const system = message.system as Record<string, unknown>;
    expect(system).toEqual({
      body: `User Ana changed from ${ANA} to 15550003333`,
      wa_id: '15550003333',
      user_id: sampleUserId('15550003333'),
      previous_user_id: sampleUserId(ANA),
      type: 'user_changed_number',
    });
    expect(message.from_user_id).toBe(system.previous_user_id);
    const [event] = toWebhookEvents(payload).events;
    expect(event).toMatchObject({
      identityChange: {
        type: 'user_changed_number',
        previous: { userId: sampleUserId(ANA), phone: ANA, parentUserId: undefined },
        current: { userId: sampleUserId('15550003333'), phone: '15550003333' },
      },
    });
  });

  it('adds the new and previous parent ids to a number change for parentUserId', () => {
    const system = itemOf(simulator().build('message.system', { parentUserId: PARENT }))
      .system as Record<string, unknown>;
    expect(system.previous_parent_user_id).toBe(PARENT);
    expect(system.parent_user_id).toMatch(/^US\.ENT\.\d{20}$/);
    expect(system.parent_user_id).not.toBe(PARENT);
    expect(Object.keys(system)).toEqual([
      'body',
      'wa_id',
      'user_id',
      'previous_user_id',
      'parent_user_id',
      'previous_parent_user_id',
      'type',
    ]);
  });

  it('keeps the number change of before user ids for fromUserId: null', () => {
    const system = itemOf(simulator().build('message.system', { fromUserId: null })).system;
    expect(system).toEqual({
      body: 'User Test User changed from 15550001111 to 15550003333',
      wa_id: '15550003333',
      type: 'user_changed_number',
    });
  });

  it('reports a user id change without a phone number for systemType user_changed_user_id', () => {
    const payload = simulator().build('message.system', {
      from: null,
      systemType: 'user_changed_user_id',
      parentUserId: PARENT,
    });
    const message = itemOf(payload);
    const system = message.system as Record<string, unknown>;
    const previous = sampleUserId('15550001111');
    expect(system).toEqual({
      body: `User changed from ${previous} to ${String(system.user_id)}`,
      user_id: expect.stringMatching(/^US\.\d{20}$/),
      previous_user_id: previous,
      parent_user_id: expect.stringMatching(/^US\.ENT\.\d{20}$/),
      previous_parent_user_id: PARENT,
      type: 'user_changed_user_id',
    });
    expect(system.user_id).not.toBe(previous);
    expect(message).not.toHaveProperty('from');
    expect(message).toMatchObject({ from_user_id: previous, from_parent_user_id: PARENT });
    expect(WebhookPayloadSchema.parse(payload)).toEqual(payload);
    const [event] = toWebhookEvents(payload).events;
    expect(event).toMatchObject({
      name: 'message.system',
      identityChange: {
        type: 'user_changed_user_id',
        previous: { userId: previous, parentUserId: PARENT, phone: undefined },
        current: { userId: system.user_id, parentUserId: system.parent_user_id, phone: undefined },
      },
    });
  });

  it('never gives a user id change a wa_id, even when the sender has a phone number', () => {
    const system = itemOf(
      simulator().build('message.system', { from: ANA, systemType: 'user_changed_user_id' }),
    ).system as Record<string, unknown>;
    expect(system).not.toHaveProperty('wa_id');
    expect(system).toMatchObject({
      user_id: sampleUserId('15550003333'),
      previous_user_id: sampleUserId(ANA),
    });
  });

  it('derives deterministic new ids that always differ from the previous ones', () => {
    const build = () =>
      itemOf(
        simulator().build('message.system', {
          fromUserId: sampleUserId('15550003333'),
          parentUserId: PARENT,
          systemType: 'user_changed_user_id',
        }),
      ).system as Record<string, unknown>;
    const system = build();
    expect(system.previous_user_id).toBe(sampleUserId('15550003333'));
    expect(system.user_id).not.toBe(system.previous_user_id);
    expect(system.user_id).toMatch(/^US\.\d{20}$/);
    expect(build()).toEqual(system);
    const moved = itemOf(simulator().build('message.system', { from: '15550003333' }))
      .system as Record<string, unknown>;
    expect(moved.wa_id).toBe('15550004444');
  });

  it('refuses a user id change without a user id, and sends a given system object as is', () => {
    expect(() =>
      simulator().build('message.system', { fromUserId: null, systemType: 'user_changed_user_id' }),
    ).toThrow(/fromUserId/);
    const system = { type: 'customer_identity_changed', identity: 'x' };
    expect(
      itemOf(simulator().build('message.system', { system, systemType: 'user_changed_user_id' }))
        .system,
    ).toEqual(system);
  });

  it.each(WEBHOOK_EVENT_NAMES)('builds %s with identity inputs as a valid payload', (name) => {
    const input = name.startsWith('message.')
      ? {
          from: null,
          parentUserId: PARENT,
          ...(name === 'message.system' ? {} : { username: 'u' }),
        }
      : name.startsWith('status.')
        ? { recipientId: null, parentUserId: PARENT }
        : name === 'user.preference'
          ? { waId: null, parentUserId: PARENT, username: 'u' }
          : {};
    const payload = simulator().build(name, input as never);
    expect(WebhookPayloadSchema.parse(payload)).toStrictEqual(payload);
    const { events, issues } = toWebhookEvents(payload);
    expect(issues).toEqual([]);
    expect(events.map((event) => event.name)).toEqual([name]);
    if ('user' in (events[0] ?? {})) {
      expect(events[0]).toMatchObject({ user: { parentUserId: PARENT } });
    }
  });
});

describe('referrals', () => {
  it.each(MESSAGE_NAMES)('adds a Click to WhatsApp referral to %s on request', (name) => {
    const payload = simulator().build(name, { referral: true });
    const referral = itemOf(payload).referral as Record<string, unknown>;
    expect(referral.source_type).toBe('ad');
    expect(referral.ctwa_clid).toEqual(expect.any(String));
    const [event] = toWebhookEvents(payload).events;
    expect(event).toMatchObject({ referral, message: { referral } });
  });

  it('keeps the sample fields under a partial referral', () => {
    const referral = itemOf(
      simulator().build('message.text', { referral: { headline: 'Spring sale', source_id: '9' } }),
    ).referral;
    expect(referral).toMatchObject({
      headline: 'Spring sale',
      source_id: '9',
      source_type: 'ad',
      ctwa_clid: expect.any(String),
    });
    expect(itemOf(simulator().build('message.text'))).not.toHaveProperty('referral');
  });
});

describe('WebhookSimulator.batch', () => {
  it('dispatches the events of the payloads in the order given', async () => {
    const sim = simulator();
    const a = sim.build('message.text');
    const b = sim.build('status.delivered');
    const c = sim.build('template.status');
    const payload = sim.batch([a, b, c]);
    expect(WebhookPayloadSchema.safeParse(payload).success).toBe(true);
    expect(toWebhookEvents(payload).events.map((event) => event.name)).toEqual([
      'message.text',
      'status.delivered',
      'template.status',
    ]);
    const { router, events } = standInRouter();
    expect((await sim.deliver(router, payload)).status).toBe(200);
    expect(events.map((event) => event.name)).toEqual([
      'message.text',
      'status.delivered',
      'template.status',
    ]);
  });

  it('joins statuses of one phone number into one change, as Graph batches them', () => {
    const sim = simulator();
    const statuses = (['status.sent', 'status.delivered', 'status.read'] as const).map((name) =>
      sim.build(name, { messageId: 'wamid.same' }),
    );
    const payload = sim.batch(statuses);
    expect(payload.entry).toHaveLength(1);
    expect(payload.entry[0]?.changes).toHaveLength(1);
    expect(
      (changeValue(payload).statuses as Array<{ status: string }>).map((s) => s.status),
    ).toEqual(['sent', 'delivered', 'read']);
  });

  it('keeps changes apart when joining would reorder items or mix senders', () => {
    const sim = simulator();
    const status = sim.build('status.read');
    const fromAda = sim.build('message.text', { from: '15550002222' });
    const fromBo = sim.build('message.text', { from: '15550003333' });
    const payload = sim.batch([status, fromAda, fromBo]);
    expect(payload.entry).toHaveLength(1);
    expect(payload.entry[0]?.changes).toHaveLength(3);
    expect(toWebhookEvents(payload).events.map((event) => event.name)).toEqual([
      'status.read',
      'message.text',
      'message.text',
    ]);
  });

  it('keeps entries with different times apart, so their keys stay as built', () => {
    const sim = simulator();
    const first = sim.build('template.status', { time: 1 });
    const second = sim.build('template.status', { time: 2, event: 'PAUSED' });
    const payload = sim.batch([first, second]);
    expect(payload.entry.map((entry) => entry.time)).toEqual([1, 2]);
    const keys = toWebhookEvents(payload).events.map((event) => event.key);
    expect(keys).toEqual([
      ...toWebhookEvents(first).events.map((event) => event.key),
      ...toWebhookEvents(second).events.map((event) => event.key),
    ]);
  });

  it('leaves its inputs unchanged', () => {
    const sim = simulator();
    const a = sim.build('status.sent');
    const b = sim.build('status.delivered');
    const before = structuredClone([a, b]);
    sim.batch([a, b]);
    expect([a, b]).toStrictEqual(before);
  });

  it('gives an empty payload for no payloads', () => {
    expect(simulator().batch([])).toEqual({ object: 'whatsapp_business_account', entry: [] });
  });
});

describe('signing', () => {
  it('signs bytes and strings with the app secret', () => {
    const bytes = new TextEncoder().encode('{"object":"x"}');
    expect(simulator().sign(bytes)).toBe(computeSignature(bytes, SECRET));
    expect(simulator().sign('{"object":"x"}')).toBe(computeSignature(bytes, SECRET));
  });

  it('builds a signed POST whose raw body is exactly the bytes signed', () => {
    const sim = simulator();
    const payload = sim.build('message.text');
    const request = sim.request(payload);
    expect(request.method).toBe('POST');
    expect(request.rawBody).toBeInstanceOf(Uint8Array);
    const body = request.rawBody ?? new Uint8Array();
    expect(header(request.headers, 'x-hub-signature-256')).toBe(computeSignature(body, SECRET));
    expect(header(request.headers, 'content-type')).toBe('application/json');
    expect(header(request.headers, 'x-myna-simulator')).toBe('1');
    expect(JSON.parse(new TextDecoder().decode(body))).toStrictEqual(payload);
  });

  it('escapes every non-ASCII character as Graph does, so no byte is above 0x7F', () => {
    const sim = simulator();
    const payload = sim.build('message.text', { body: 'Café 😀', profileName: 'Zoë' });
    const body = sim.request(payload).rawBody ?? new Uint8Array();
    expect(body.every((byte) => byte <= 0x7f)).toBe(true);
    const text = new TextDecoder().decode(body);
    expect(text).toContain('Caf\\u00e9 \\ud83d\\ude00');
    expect(text).toContain('Zo\\u00eb');
    expect(JSON.parse(text)).toStrictEqual(payload);
  });

  it('sends raw UTF-8 when escaping is off', async () => {
    const sim = simulator({ escapeNonAscii: false });
    const payload = sim.build('message.text', { body: 'Café' });
    const request = sim.request(payload);
    const body = request.rawBody ?? new Uint8Array();
    expect(new TextDecoder().decode(body)).toContain('Café');
    expect(body.some((byte) => byte > 0x7f)).toBe(true);
    const { router } = standInRouter();
    expect((await sim.deliver(router, payload)).status).toBe(200);
  });

  it('omits the signature for signature: null, and signs with another secret on request', async () => {
    const sim = simulator();
    const payload = sim.build('message.text');
    const unsigned = sim.request(payload, { signature: null });
    expect(header(unsigned.headers, 'x-hub-signature-256')).toBeUndefined();

    const { router } = standInRouter();
    expect((await sim.deliver(router, payload, { signature: null })).status).toBe(401);
    expect((await sim.deliver(router, payload, { appSecret: 'other' })).status).toBe(401);
    expect((await sim.deliver(router, payload)).status).toBe(200);

    const other = sim.request(payload, { appSecret: 'other' });
    expect(header(other.headers, 'x-hub-signature-256')).toBe(
      computeSignature(other.rawBody ?? new Uint8Array(), 'other'),
    );
  });

  it('sends a given signature as is, and merges extra headers', () => {
    const request = simulator().request(simulator().build('status.read'), {
      signature: 'sha256=abc',
      headers: { 'X-Trace': 't-1', 'Content-Type': 'application/json; charset=utf-8' },
    });
    expect(request.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'x-hub-signature-256': 'sha256=abc',
      'x-myna-simulator': '1',
      'x-trace': 't-1',
    });
  });
});

describe('delivery over HTTP', () => {
  interface Received {
    readonly method: string | undefined;
    readonly url: string | undefined;
    readonly headers: IncomingHttpHeaders;
    readonly body: Buffer;
  }
  let server: Server;
  let base: string;
  const received: Received[] = [];
  let answer: { status: number; body: string; location?: string } = { status: 200, body: '' };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks),
        });
        res.writeHead(answer.status, answer.location ? { location: answer.location } : {});
        res.end(answer.body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    received.length = 0;
    answer = { status: 200, body: '' };
    vi.unstubAllGlobals();
  });

  it('POSTs the signed body with the simulator headers and returns the answer', async () => {
    const sim = simulator();
    const payload = sim.build('message.text', { body: 'Olá' });
    answer = { status: 202, body: 'queued' };
    const result = await sim.deliver(`${base}/hook?x=1`, payload);

    expect(result).toEqual({ status: 202, body: 'queued', payload });
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/hook?x=1');
    expect(request?.headers['content-type']).toBe('application/json');
    expect(request?.headers['x-myna-simulator']).toBe('1');
    expect(request?.headers['x-hub-signature-256']).toBe(
      computeSignature(request?.body ?? Buffer.alloc(0), SECRET),
    );
    expect(JSON.parse(request?.body.toString('utf8') ?? '')).toStrictEqual(payload);
  });

  it('takes a URL object and a localhost URL', async () => {
    const sim = simulator();
    const payload = sim.build('status.sent');
    expect((await sim.deliver(new URL(`${base}/a`), payload)).status).toBe(200);
    const port = new URL(base).port;
    expect((await sim.deliver(`http://localhost:${port}/b`, payload)).status).toBe(200);
    expect(received.map((request) => request.url)).toEqual(['/a', '/b']);
  });

  it('does not follow a redirect', async () => {
    answer = { status: 307, body: '', location: `${base}/elsewhere` };
    const result = await simulator().deliver(`${base}/hook`, simulator().build('status.read'));
    expect(result.status).toBe(307);
    expect(received.map((request) => request.url)).toEqual(['/hook']);
  });

  it('refuses a host that is not loopback before making any request', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const payload = simulator().build('message.text');
    for (const url of ['https://example.com/hook', 'http://10.0.0.5/hook', 'http://[::2]/hook']) {
      await expect(simulator().deliver(url, payload)).rejects.toThrow(/loopback/);
    }
    await expect(simulator().deliver('ftp://127.0.0.1/hook', payload)).rejects.toThrow(/http/);
    expect(fetch).not.toHaveBeenCalled();

    const remote = simulator({ allowRemote: true });
    expect((await remote.deliver('https://example.com/hook', payload)).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects when the endpoint cannot be reached', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(
      simulator().deliver(`http://127.0.0.1:${port}/hook`, simulator().build('status.read')),
    ).rejects.toThrow();
  });
});

describe('loopback check', () => {
  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['127.10.20.30', true],
    ['[::1]', true],
    ['::1', true],
    ['10.0.0.1', false],
    ['128.0.0.1', false],
    ['example.com', false],
    ['localhost.example.com', false],
    ['[::ffff:7f00:1]', false],
  ])('treats %s as loopback: %s', (host, loopback) => {
    expect(isLoopbackHostname(host)).toBe(loopback);
  });

  it('sees through other spellings of loopback addresses', () => {
    expect(deliveryProblem('http://127.1:8080/', false)).toBeUndefined();
    expect(deliveryProblem('http://0x7f.0.0.1/', false)).toBeUndefined();
    expect(deliveryProblem('http://[0:0:0:0:0:0:0:1]/', false)).toBeUndefined();
    expect(deliveryProblem('http://LOCALHOST/', false)).toBeUndefined();
  });

  it('names the host, never the full URL, when it refuses', () => {
    const problem = deliveryProblem('https://hooks.example.com/path?token=abc', false);
    expect(problem).toContain('hooks.example.com');
    expect(problem).not.toContain('token');
    expect(deliveryProblem('https://hooks.example.com/', true)).toBeUndefined();
    expect(deliveryProblem('not a url', true)).toMatch(/valid/);
  });
});
