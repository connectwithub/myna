import { describe, expect, it } from 'vitest';
import { toWebhookEvents, WEBHOOK_EVENT_NAMES, type WebhookEvent } from '../src/index.js';

// One hand-written payload per event, in Meta's wire format with synthetic
// values. Only the name, the key and the base fields are checked here; the
// fields each kind adds have their own tests.

const WABA = '200000000000001';
const PHONE_NUMBER_ID = '100000000000001';
const DISPLAY = '15550000000';
const USER = '15550001111';
const METADATA = { display_phone_number: DISPLAY, phone_number_id: PHONE_NUMBER_ID };
const ITEM_TIME = '1790000000';
const ENTRY_TIME = 1790000500;

function body(field: string, value: unknown, time?: number) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: WABA, ...(time === undefined ? {} : { time }), changes: [{ value, field }] }],
  };
}

function message(id: string, fields: Record<string, unknown>) {
  return body('messages', {
    messaging_product: 'whatsapp',
    metadata: METADATA,
    contacts: [{ profile: { name: 'Test User' }, wa_id: USER }],
    messages: [{ from: USER, id, timestamp: ITEM_TIME, ...fields }],
  });
}

function status(id: string, value: string) {
  return body('messages', {
    messaging_product: 'whatsapp',
    metadata: METADATA,
    statuses: [{ id, status: value, timestamp: ITEM_TIME, recipient_id: USER }],
  });
}

const MEDIA = { id: '300000000000001', mime_type: 'image/jpeg', sha256: 'c2hh' };
const AT_ITEM = new Date(Number(ITEM_TIME) * 1000);
const AT_ENTRY = new Date(ENTRY_TIME * 1000);

interface Row {
  payload: unknown;
  key: string | undefined;
  field: string;
  metadata: boolean;
  occurredAt: Date | undefined;
}

const messageRow = (id: string, fields: Record<string, unknown>): Row => ({
  payload: message(id, fields),
  key: `message:${id}`,
  field: 'messages',
  metadata: true,
  occurredAt: AT_ITEM,
});

const statusRow = (id: string, value: string): Row => ({
  payload: status(id, value),
  key: `status:${id}:${value}`,
  field: 'messages',
  metadata: true,
  occurredAt: AT_ITEM,
});

const fieldRow = (field: string, value: unknown, key: string | undefined): Row => ({
  payload: body(field, value, ENTRY_TIME),
  key,
  field,
  metadata: false,
  occurredAt: AT_ENTRY,
});

const ROWS: Readonly<Record<WebhookEvent['name'], Row>> = {
  'message.text': messageRow('wamid.text', { type: 'text', text: { body: 'Hello' } }),
  'message.image': messageRow('wamid.image', { type: 'image', image: MEDIA }),
  'message.video': messageRow('wamid.video', { type: 'video', video: MEDIA }),
  'message.audio': messageRow('wamid.audio', { type: 'audio', audio: { ...MEDIA, voice: true } }),
  'message.document': messageRow('wamid.document', {
    type: 'document',
    document: { ...MEDIA, filename: 'a.pdf' },
  }),
  'message.sticker': messageRow('wamid.sticker', { type: 'sticker', sticker: MEDIA }),
  'message.reaction': messageRow('wamid.reaction', {
    type: 'reaction',
    reaction: { message_id: 'wamid.out', emoji: '👍' },
  }),
  'message.location': messageRow('wamid.location', {
    type: 'location',
    location: { latitude: 51.5, longitude: -0.12 },
  }),
  'message.contacts': messageRow('wamid.contacts', {
    type: 'contacts',
    contacts: [{ name: { formatted_name: 'Sample Person' } }],
  }),
  'message.button': messageRow('wamid.button', {
    type: 'button',
    button: { text: 'Yes', payload: 'yes' },
    context: { from: DISPLAY, id: 'wamid.out' },
  }),
  'message.button_reply': messageRow('wamid.button_reply', {
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Yes' } },
  }),
  'message.list_reply': messageRow('wamid.list_reply', {
    type: 'interactive',
    interactive: { type: 'list_reply', list_reply: { id: 'r1', title: 'Row' } },
  }),
  'message.flow_reply': messageRow('wamid.flow_reply', {
    type: 'interactive',
    interactive: {
      type: 'nfm_reply',
      nfm_reply: { name: 'flow', body: 'Sent', response_json: '{"flow_token":"t-1"}' },
    },
  }),
  'message.order': messageRow('wamid.order', { type: 'order', order: { catalog_id: '1' } }),
  'message.system': messageRow('wamid.system', {
    type: 'system',
    system: { type: 'user_changed_number', wa_id: '15550002222' },
  }),
  'message.edit': messageRow('wamid.edit', {
    type: 'edit',
    edit: { original_message_id: 'wamid.original', message: { type: 'text' } },
  }),
  'message.revoke': messageRow('wamid.revoke', {
    type: 'revoke',
    revoke: { original_message_id: 'wamid.original' },
  }),
  'message.unsupported': messageRow('wamid.unsupported', {
    type: 'unsupported',
    errors: [{ code: 131051, title: 'Message type unknown' }],
    unsupported: { type: 'poll' },
  }),
  'message.unknown': messageRow('wamid.unknown', { type: 'future_type', future_type: {} }),
  'status.sent': statusRow('wamid.out1', 'sent'),
  'status.delivered': statusRow('wamid.out1', 'delivered'),
  'status.read': statusRow('wamid.out1', 'read'),
  'status.played': statusRow('wamid.out1', 'played'),
  'status.failed': statusRow('wamid.out1', 'failed'),
  'status.deleted': statusRow('wamid.out1', 'deleted'),
  'status.unknown': statusRow('wamid.out1', 'future_status'),
  'platform.error': {
    payload: body(
      'messages',
      { messaging_product: 'whatsapp', metadata: METADATA, errors: [{ code: 131000 }] },
      ENTRY_TIME,
    ),
    key: undefined,
    field: 'messages',
    metadata: true,
    occurredAt: AT_ENTRY,
  },
  'template.status': fieldRow(
    'message_template_status_update',
    { event: 'APPROVED', message_template_id: 400000000000001, reason: 'NONE' },
    `template.status:400000000000001:APPROVED:${ENTRY_TIME}`,
  ),
  'template.quality': fieldRow(
    'message_template_quality_update',
    { message_template_id: 400000000000001, new_quality_score: 'YELLOW' },
    `template.quality:400000000000001:YELLOW:${ENTRY_TIME}`,
  ),
  'template.category': fieldRow(
    'template_category_update',
    { message_template_id: '400000000000001', new_category: 'MARKETING' },
    `template.category:400000000000001:MARKETING:${ENTRY_TIME}`,
  ),
  'account.update': fieldRow(
    'account_update',
    { event: 'ACCOUNT_VIOLATION', violation_info: { violation_type: 'SPAM' } },
    `account.update:${WABA}:ACCOUNT_VIOLATION:${ENTRY_TIME}`,
  ),
  'phone_number.quality': fieldRow(
    'phone_number_quality_update',
    { display_phone_number: DISPLAY, event: 'THROUGHPUT_UPGRADE', current_limit: 'TIER_2K' },
    `phone_number.quality:${WABA}:${DISPLAY}:THROUGHPUT_UPGRADE:${ENTRY_TIME}`,
  ),
  'phone_number.name': fieldRow(
    'phone_number_name_update',
    { display_phone_number: DISPLAY, decision: 'APPROVED', requested_verified_name: 'Myna' },
    `phone_number.name:${WABA}:${DISPLAY}:APPROVED:${ENTRY_TIME}`,
  ),
  'phone_number.username': fieldRow(
    'business_username_updates',
    { display_phone_number: DISPLAY, username: 'myna.test', status: 'approved' },
    `phone_number.username:${WABA}:${DISPLAY}:approved:myna.test:${ENTRY_TIME}`,
  ),
  'change.unknown': fieldRow('flows', { event: 'FLOW_STATUS_CHANGE', flow_id: '1' }, undefined),
  'user.preference': {
    payload: body('user_preferences', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [{ profile: { name: 'Test User' }, wa_id: USER }],
      user_preferences: [
        {
          wa_id: USER,
          detail: 'User requested to stop marketing messages',
          category: 'marketing_messages',
          value: 'stop',
          timestamp: Number(ITEM_TIME),
        },
      ],
    }),
    key: `user.preference:${USER}:marketing_messages:stop:${ITEM_TIME}`,
    field: 'user_preferences',
    metadata: true,
    occurredAt: AT_ITEM,
  },
};

/** The base fields of an event, so later fields do not change these checks. */
function baseOf(event: WebhookEvent) {
  const { name, key, field, wabaId, phoneNumberId, displayPhoneNumber, occurredAt } = event;
  return { name, key, field, wabaId, phoneNumberId, displayPhoneNumber, occurredAt };
}

describe('toWebhookEvents', () => {
  it('has a sample for every event name', () => {
    expect(Object.keys(ROWS)).toEqual([...WEBHOOK_EVENT_NAMES]);
  });

  it.each(WEBHOOK_EVENT_NAMES.map((name) => [name, ROWS[name]] as const))(
    'turns a %s payload into one event with its key and base fields',
    (name, row) => {
      const { events, issues } = toWebhookEvents(row.payload);
      expect(issues).toEqual([]);
      expect(events).toHaveLength(1);
      expect(baseOf(events[0] as WebhookEvent)).toEqual({
        name,
        key: row.key,
        field: row.field,
        wabaId: WABA,
        phoneNumberId: row.metadata ? PHONE_NUMBER_ID : undefined,
        displayPhoneNumber: row.metadata ? DISPLAY : undefined,
        occurredAt: row.occurredAt,
      });
    },
  );

  it('keeps Meta’s object on the event', () => {
    const [text] = toWebhookEvents(ROWS['message.text'].payload).events;
    expect(text).toMatchObject({ message: { id: 'wamid.text', text: { body: 'Hello' } } });
    const [read] = toWebhookEvents(ROWS['status.read'].payload).events;
    expect(read).toMatchObject({ update: { id: 'wamid.out1', status: 'read' } });
    const [flows] = toWebhookEvents(ROWS['change.unknown'].payload).events;
    expect(flows).toMatchObject({ value: { event: 'FLOW_STATUS_CHANGE', flow_id: '1' } });
  });

  it('names a flow reply only for an nfm_reply named flow or unnamed', () => {
    const named = (name?: string) =>
      toWebhookEvents(
        message('wamid.nfm', {
          type: 'interactive',
          interactive: {
            type: 'nfm_reply',
            nfm_reply: { ...(name === undefined ? {} : { name }), response_json: '{}' },
          },
        }),
      ).events.map((event) => event.name);
    expect(named(undefined)).toEqual(['message.flow_reply']);
    expect(named('flow')).toEqual(['message.flow_reply']);
    expect(named('address_message')).toEqual(['message.unknown']);
  });

  it('names an undocumented interactive reply message.unknown', () => {
    const { events, issues } = toWebhookEvents(
      message('wamid.future', { type: 'interactive', interactive: { type: 'future_reply' } }),
    );
    expect(issues).toEqual([]);
    expect(events.map((event) => [event.name, event.key])).toEqual([
      ['message.unknown', 'message:wamid.future'],
    ]);
  });

  it('turns a messages change with no messages, statuses or errors into change.unknown', () => {
    const { events, issues } = toWebhookEvents(
      body('messages', { metadata: METADATA, future_array: [{ id: 'x' }] }),
    );
    expect(issues).toEqual([]);
    expect(events.map(baseOf)).toEqual([
      {
        name: 'change.unknown',
        key: undefined,
        field: 'messages',
        wabaId: WABA,
        phoneNumberId: PHONE_NUMBER_ID,
        displayPhoneNumber: DISPLAY,
        occurredAt: undefined,
      },
    ]);
  });

  it('ignores an unknown array next to known ones', () => {
    const { events } = toWebhookEvents(
      body('messages', {
        metadata: METADATA,
        statuses: [{ id: 'wamid.a', status: 'read', timestamp: ITEM_TIME, recipient_id: USER }],
        future_array: [{ id: 'x' }],
      }),
    );
    expect(events.map((event) => event.name)).toEqual(['status.read']);
  });

  it('gives occurredAt undefined when the source time is absent or not a number', () => {
    const noTime = toWebhookEvents(body('account_update', { event: 'ACCOUNT_DELETED' })).events;
    expect(noTime[0]?.occurredAt).toBeUndefined();
    expect(noTime[0]?.key).toBe(`account.update:${WABA}:ACCOUNT_DELETED:`);
    const badStamp = toWebhookEvents(statusWithTime('soon'));
    expect(badStamp.events[0]?.occurredAt).toBeUndefined();
  });

  it('yields events in document order: entries, changes, then messages, statuses and errors', () => {
    const value = (suffix: string) => ({
      metadata: METADATA,
      errors: [{ code: 131000 }],
      statuses: [
        { id: `wamid.s${suffix}`, status: 'sent', timestamp: ITEM_TIME, recipient_id: USER },
      ],
      messages: [
        {
          from: USER,
          id: `wamid.m${suffix}`,
          timestamp: ITEM_TIME,
          type: 'text',
          text: { body: 'x' },
        },
      ],
    });
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: WABA,
          changes: [
            { field: 'messages', value: value('1') },
            { field: 'account_update', value: { event: 'ACCOUNT_DELETED' } },
          ],
        },
        {
          id: '200000000000002',
          time: ENTRY_TIME,
          changes: [
            { field: 'flows', value: {} },
            { field: 'messages', value: value('2') },
          ],
        },
      ],
    };
    const { events, issues } = toWebhookEvents(payload);
    expect(issues).toEqual([]);
    expect(events.map((event) => `${event.wabaId} ${event.name} ${event.key ?? '-'}`)).toEqual([
      `${WABA} message.text message:wamid.m1`,
      `${WABA} status.sent status:wamid.s1:sent`,
      `${WABA} platform.error -`,
      `${WABA} account.update account.update:${WABA}:ACCOUNT_DELETED:`,
      '200000000000002 change.unknown -',
      '200000000000002 message.text message:wamid.m2',
      '200000000000002 status.sent status:wamid.s2:sent',
      '200000000000002 platform.error -',
    ]);
  });

  it('skips an invalid item with one issue rooted at the payload and keeps the rest', () => {
    const payload = body('messages', {
      metadata: METADATA,
      messages: [
        { from: USER, id: 'wamid.a', timestamp: ITEM_TIME, type: 'text', text: { body: 'a' } },
        { from: USER, timestamp: ITEM_TIME, type: 'text', text: { body: 'b' } },
        { from: USER, id: 'wamid.c', timestamp: ITEM_TIME, type: 'text', text: { body: 'c' } },
      ],
      statuses: [{ id: 'wamid.s', status: 'read', timestamp: ITEM_TIME, recipient_id: USER }],
    });
    const { events, issues } = toWebhookEvents(payload);
    expect(events.map((event) => event.key)).toEqual([
      'message:wamid.a',
      'message:wamid.c',
      'status:wamid.s:read',
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toEqual(['entry', 0, 'changes', 0, 'value', 'messages', 1, 'id']);
  });

  it('reports one issue per invalid item, however many problems it has', () => {
    const { events, issues } = toWebhookEvents(
      body('messages', { metadata: METADATA, messages: [{ type: 'text' }] }),
    );
    expect(events).toEqual([]);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path.slice(0, 7)).toEqual(['entry', 0, 'changes', 0, 'value', 'messages', 0]);
    expect(issues[0]?.message).toMatch(/more in this item/);
  });

  it.each([
    [
      'a documented message type with a broken body',
      message('wamid.a', { type: 'text', text: {} }),
      ['entry', 0, 'changes', 0, 'value', 'messages', 0, 'text', 'body'],
    ],
    [
      'an entry without an id',
      { object: 'whatsapp_business_account', entry: [{ changes: [] }] },
      ['entry', 0, 'id'],
    ],
    [
      'an entry whose time is not a number',
      { object: 'whatsapp_business_account', entry: [{ id: WABA, time: '1', changes: [] }] },
      ['entry', 0, 'time'],
    ],
    [
      'a change without a field',
      { object: 'whatsapp_business_account', entry: [{ id: WABA, changes: [{ value: {} }] }] },
      ['entry', 0, 'changes', 0, 'field'],
    ],
    [
      'a change without a value',
      { object: 'whatsapp_business_account', entry: [{ id: WABA, changes: [{ field: 'flows' }] }] },
      ['entry', 0, 'changes', 0, 'value'],
    ],
    [
      'a messages value that is not an object',
      body('messages', 'x'),
      ['entry', 0, 'changes', 0, 'value'],
    ],
    [
      'statuses that are not an array',
      body('messages', { metadata: METADATA, statuses: {} }),
      ['entry', 0, 'changes', 0, 'value', 'statuses'],
    ],
    [
      'a template update without its event',
      body('message_template_status_update', { message_template_id: 1 }),
      ['entry', 0, 'changes', 0, 'value', 'event'],
    ],
    [
      'a preference change without its category',
      body('user_preferences', {
        user_preferences: [{ wa_id: USER, value: 'stop' }],
      }),
      ['entry', 0, 'changes', 0, 'value', 'user_preferences', 0, 'category'],
    ],
    [
      'a preference change without its items',
      body('user_preferences', { metadata: METADATA }),
      ['entry', 0, 'changes', 0, 'value', 'user_preferences'],
    ],
  ])('reports %s at its path, with no event', (_name, payload, path) => {
    const { events, issues } = toWebhookEvents(payload);
    expect(events).toEqual([]);
    expect(issues.map((issue) => issue.path)).toEqual([path]);
  });

  it('still dispatches the messages of a change whose metadata or contacts are invalid', () => {
    const payload = body('messages', {
      metadata: { phone_number_id: 1 },
      contacts: [{ wa_id: 15550001111 }],
      messages: [
        { from: USER, id: 'wamid.a', timestamp: ITEM_TIME, type: 'text', text: { body: 'a' } },
      ],
    });
    const { events, issues } = toWebhookEvents(payload);
    expect(events.map(baseOf)).toEqual([
      {
        name: 'message.text',
        key: 'message:wamid.a',
        field: 'messages',
        wabaId: WABA,
        phoneNumberId: undefined,
        displayPhoneNumber: undefined,
        occurredAt: AT_ITEM,
      },
    ]);
    expect(issues.map((issue) => issue.path)).toEqual([
      ['entry', 0, 'changes', 0, 'value', 'metadata', 'display_phone_number'],
      ['entry', 0, 'changes', 0, 'value', 'contacts', 0, 'wa_id'],
    ]);
  });

  it('reports a missing object field but still reads the entries', () => {
    const { object: _object, ...payload } = ROWS['message.text'].payload as Record<string, unknown>;
    const { events, issues } = toWebhookEvents(payload);
    expect(events).toHaveLength(1);
    expect(issues.map((issue) => issue.path)).toEqual([['object']]);
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', []],
    ['an empty object', {}],
    ['entry as a string', { entry: 'x' }],
    ['a null entry', { entry: [null] }],
    ['an empty change', { entry: [{ changes: [{}] }] }],
  ])('never throws, and reports %s', (_name, payload) => {
    const result = toWebhookEvents(payload);
    expect(result.events).toEqual([]);
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('never throws on random JSON values', () => {
    const random = seeded(20261001);
    for (let i = 0; i < 200; i++) {
      const value = randomJson(random, 0);
      const result = toWebhookEvents(i % 2 === 0 ? value : { object: 'x', entry: [value] });
      expect(Array.isArray(result.events)).toBe(true);
      expect(Array.isArray(result.issues)).toBe(true);
    }
  });
});

function statusWithTime(timestamp: string) {
  return body('messages', {
    metadata: METADATA,
    statuses: [{ id: 'wamid.a', status: 'sent', timestamp, recipient_id: USER }],
  });
}

/** A small deterministic generator, so a failure reproduces. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

const KEYS = ['entry', 'changes', 'field', 'value', 'messages', 'statuses', 'id', 'type', 'x'];

function randomJson(random: () => number, depth: number): unknown {
  const pick = Math.floor(random() * (depth > 3 ? 4 : 6));
  switch (pick) {
    case 0:
      return null;
    case 1:
      return random() < 0.5;
    case 2:
      return Math.floor(random() * 1000);
    case 3:
      return KEYS[Math.floor(random() * KEYS.length)];
    case 4:
      return Array.from({ length: Math.floor(random() * 3) }, () => randomJson(random, depth + 1));
    default:
      return Object.fromEntries(
        Array.from({ length: Math.floor(random() * 4) }, () => [
          KEYS[Math.floor(random() * KEYS.length)],
          randomJson(random, depth + 1),
        ]),
      );
  }
}
