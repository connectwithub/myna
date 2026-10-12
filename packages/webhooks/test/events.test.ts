import { describe, expect, it } from 'vitest';
import { groupOf } from '../src/events/names.js';
import {
  toWebhookEvents,
  WEBHOOK_EVENT_NAMES,
  type WebhookEvent,
  type WebhookEventName,
} from '../src/index.js';

// One documented sample per event name, in Meta's wire format with synthetic
// values, sent through toWebhookEvents. Each sample carries a field Meta's
// reference does not name, which must survive on the object the event keeps.

const WABA = '200000000000001';
const PHONE_NUMBER_ID = '100000000000001';
const DISPLAY = '15550000000';
const USER = '15550001111';
const ITEM_TIME = '1790000000';
const ENTRY_TIME = 1790000500;
const METADATA = { display_phone_number: DISPLAY, phone_number_id: PHONE_NUMBER_ID };
const CONTACT = { profile: { name: 'Test User' }, wa_id: USER };
const AT_ITEM = new Date(Number(ITEM_TIME) * 1000);
const AT_ENTRY = new Date(ENTRY_TIME * 1000);

/** A `user` as an event carries it: every field present, `undefined` unless given. */
function identity(key: string, fields: Record<string, string>): Record<string, unknown> {
  return {
    key,
    userId: undefined,
    parentUserId: undefined,
    phone: undefined,
    username: undefined,
    profileName: undefined,
    ...fields,
  };
}

/** The keys every event has. */
const BASE_KEYS = [
  'name',
  'key',
  'field',
  'wabaId',
  'phoneNumberId',
  'displayPhoneNumber',
  'occurredAt',
];

/** Where an event keeps Meta's object. */
type RawKey = 'message' | 'update' | 'value';

interface Sample {
  readonly payload: unknown;
  readonly group: string;
  readonly field: string;
  readonly key: string | undefined;
  readonly occurredAt: Date;
  /** True when the field carries `value.metadata`. */
  readonly metadata: boolean;
  /** Where the event keeps Meta's object, and that object; absent for `platform.error`. */
  readonly raw?: { readonly at: RawKey; readonly value: Record<string, unknown> };
  /** Every field the event has besides the base fields and the raw object. */
  readonly derived: Readonly<Record<string, unknown>>;
}

function envelope(field: string, value: unknown, time?: number) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: WABA, ...(time === undefined ? {} : { time }), changes: [{ value, field }] }],
  };
}

/** A sample of the `messages` field with one inbound message. */
function messageSample(
  id: string,
  fields: Record<string, unknown>,
  derived: Record<string, unknown>,
  options: { contacts?: boolean; replyTo?: string } = {},
): Sample {
  const item = { from: USER, id, timestamp: ITEM_TIME, future_field: 'kept', ...fields };
  const value = {
    messaging_product: 'whatsapp',
    metadata: METADATA,
    ...(options.contacts === false ? {} : { contacts: [CONTACT] }),
    messages: [item],
  };
  return {
    payload: envelope('messages', value),
    group: 'message',
    field: 'messages',
    key: `message:${id}`,
    occurredAt: AT_ITEM,
    metadata: true,
    raw: { at: 'message', value: item },
    derived: {
      messageId: id,
      from: USER,
      fromUserId: undefined,
      contact: options.contacts === false ? undefined : CONTACT,
      user: identity(
        USER,
        options.contacts === false ? { phone: USER } : { phone: USER, profileName: 'Test User' },
      ),
      replyTo: options.replyTo,
      referral: undefined,
      ...derived,
    },
  };
}

const ERROR_131047 = {
  code: 131047,
  title: 'Re-engagement message',
  message: 'Re-engagement message',
  error_data: {
    details:
      'Message failed to send because more than 24 hours have passed since the customer last replied to this number.',
  },
  href: 'https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes/',
};

/** `ERROR_131047` as the event carries it. */
const CLASSIFIED_131047 = {
  code: 131047,
  title: 'Re-engagement message',
  message: 'Re-engagement message',
  details: ERROR_131047.error_data.details,
  category: 'recipient',
  retryable: false,
  raw: ERROR_131047,
};

const PRICING = { billable: true, pricing_model: 'PMP', type: 'regular', category: 'utility' };
const CONVERSATION = {
  id: 'conversation-1',
  origin: { type: 'utility' },
  expiration_timestamp: '1790086400',
};

/** A sample of the `messages` field with one status update. */
function statusSample(
  status: string,
  fields: Record<string, unknown>,
  derived: Record<string, unknown>,
): Sample {
  const item = {
    id: 'wamid.out1',
    status,
    timestamp: ITEM_TIME,
    recipient_id: USER,
    recipient_participant_id: '15550003333',
    future_field: 'kept',
    ...fields,
  };
  return {
    payload: envelope('messages', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      statuses: [item],
    }),
    group: 'status',
    field: 'messages',
    key: `status:wamid.out1:${status}`,
    occurredAt: AT_ITEM,
    metadata: true,
    raw: { at: 'update', value: item },
    derived: {
      messageId: 'wamid.out1',
      recipientId: USER,
      recipientUserId: undefined,
      contact: undefined,
      user: identity(USER, { phone: USER }),
      status,
      callbackData: undefined,
      pricing: undefined,
      conversation: undefined,
      errors: [],
      ...derived,
    },
  };
}

/** A sample of a field whose whole value is one event, sent with `entry.time`. */
function fieldSample(
  group: string,
  field: string,
  key: string | undefined,
  value: Record<string, unknown>,
  derived: Record<string, unknown>,
  at: RawKey = 'update',
): Sample {
  return {
    payload: envelope(field, value, ENTRY_TIME),
    group,
    field,
    key,
    occurredAt: AT_ENTRY,
    metadata: false,
    raw: { at, value },
    derived,
  };
}

const MEDIA = {
  id: '300000000000001',
  mime_type: 'image/jpeg',
  sha256: 'c2hhMjU2',
  url: 'https://media.invalid/1',
};

const SAMPLES: Readonly<Record<WebhookEventName, Sample>> = {
  'message.text': messageSample(
    'wamid.text',
    { type: 'text', text: { body: 'Hello there' } },
    { text: 'Hello there' },
  ),
  'message.image': messageSample(
    'wamid.image',
    { type: 'image', image: { ...MEDIA, caption: 'Look at this' } },
    { mediaId: MEDIA.id, caption: 'Look at this' },
  ),
  'message.video': messageSample(
    'wamid.video',
    { type: 'video', video: { ...MEDIA, mime_type: 'video/mp4' } },
    { mediaId: MEDIA.id, caption: undefined },
  ),
  'message.audio': messageSample(
    'wamid.audio',
    { type: 'audio', audio: { ...MEDIA, mime_type: 'audio/ogg; codecs=opus', voice: true } },
    { mediaId: MEDIA.id, voice: true },
  ),
  'message.document': messageSample(
    'wamid.document',
    {
      type: 'document',
      document: { ...MEDIA, caption: 'Invoice', filename: 'invoice.pdf' },
    },
    { mediaId: MEDIA.id, caption: 'Invoice', filename: 'invoice.pdf' },
  ),
  'message.sticker': messageSample(
    'wamid.sticker',
    { type: 'sticker', sticker: { ...MEDIA, mime_type: 'image/webp', animated: true } },
    { mediaId: MEDIA.id, animated: true },
  ),
  'message.reaction': messageSample(
    'wamid.reaction',
    { type: 'reaction', reaction: { message_id: 'wamid.out1', emoji: '👍' } },
    { targetMessageId: 'wamid.out1', emoji: '👍' },
  ),
  'message.location': messageSample(
    'wamid.location',
    {
      type: 'location',
      location: { latitude: 51.5007, longitude: -0.1246, name: 'Somewhere', address: '1 Road' },
    },
    { latitude: 51.5007, longitude: -0.1246 },
  ),
  'message.contacts': messageSample(
    'wamid.contacts',
    {
      type: 'contacts',
      contacts: [
        {
          name: { formatted_name: 'Sample Person', first_name: 'Sample' },
          phones: [{ phone: '+15550002222', wa_id: '15550002222', type: 'CELL' }],
        },
      ],
    },
    {},
  ),
  'message.button': messageSample(
    'wamid.button',
    {
      type: 'button',
      button: { text: 'Yes, please', payload: 'confirm' },
      context: { from: DISPLAY, id: 'wamid.out1' },
    },
    { payload: 'confirm', text: 'Yes, please', replyTo: 'wamid.out1' },
    { replyTo: 'wamid.out1' },
  ),
  'message.button_reply': messageSample(
    'wamid.button_reply',
    {
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'btn-1', title: 'Yes' } },
      context: { from: DISPLAY, id: 'wamid.out2' },
    },
    { buttonId: 'btn-1', title: 'Yes' },
    { replyTo: 'wamid.out2' },
  ),
  'message.list_reply': messageSample(
    'wamid.list_reply',
    {
      type: 'interactive',
      interactive: {
        type: 'list_reply',
        list_reply: { id: 'row-1', title: 'Option one', description: 'The first option' },
      },
      context: { from: DISPLAY, id: 'wamid.out3' },
    },
    { rowId: 'row-1', title: 'Option one', description: 'The first option' },
    { replyTo: 'wamid.out3' },
  ),
  'message.flow_reply': messageSample(
    'wamid.flow_reply',
    {
      type: 'interactive',
      interactive: {
        type: 'nfm_reply',
        nfm_reply: {
          name: 'flow',
          body: 'Sent',
          response_json: '{"flow_token":"t-1","rating":"5"}',
        },
      },
      context: { from: DISPLAY, id: 'wamid.out4' },
    },
    { flowToken: 't-1', response: { flow_token: 't-1', rating: '5' } },
    { replyTo: 'wamid.out4' },
  ),
  'message.order': messageSample(
    'wamid.order',
    {
      type: 'order',
      order: {
        catalog_id: '900000000000001',
        text: 'Two please',
        product_items: [
          { product_retailer_id: 'sku-1', quantity: 2, item_price: 9.5, currency: 'USD' },
        ],
      },
    },
    {},
  ),
  'message.system': messageSample(
    'wamid.system',
    {
      type: 'system',
      system: { body: 'User changed number', wa_id: '15550003333', type: 'user_changed_number' },
    },
    {
      identityChange: {
        type: 'user_changed_number',
        previous: { userId: undefined, parentUserId: undefined, phone: USER },
        current: { userId: undefined, parentUserId: undefined, phone: '15550003333' },
      },
    },
    { contacts: false },
  ),
  'message.edit': messageSample(
    'wamid.edit',
    {
      type: 'edit',
      edit: {
        original_message_id: 'wamid.original',
        message: { type: 'text', text: { body: 'Hello again' } },
      },
    },
    { originalMessageId: 'wamid.original' },
  ),
  'message.revoke': messageSample(
    'wamid.revoke',
    { type: 'revoke', revoke: { original_message_id: 'wamid.original' } },
    { originalMessageId: 'wamid.original' },
  ),
  'message.unsupported': messageSample(
    'wamid.unsupported',
    {
      type: 'unsupported',
      errors: [ERROR_131047],
      unsupported: { type: 'poll' },
    },
    { errors: [CLASSIFIED_131047], unsupportedType: 'poll' },
  ),
  'message.unknown': messageSample(
    'wamid.unknown',
    { type: 'future_type', future_type: { anything: true } },
    { type: 'future_type' },
  ),
  'status.sent': statusSample(
    'sent',
    { biz_opaque_callback_data: 'order-42', pricing: PRICING, conversation: CONVERSATION },
    { callbackData: 'order-42', pricing: PRICING, conversation: CONVERSATION },
  ),
  'status.delivered': statusSample('delivered', { pricing: PRICING }, { pricing: PRICING }),
  'status.read': statusSample('read', {}, {}),
  'status.played': statusSample('played', {}, {}),
  'status.failed': statusSample(
    'failed',
    { errors: [ERROR_131047] },
    { errors: [CLASSIFIED_131047] },
  ),
  'status.deleted': statusSample('deleted', {}, {}),
  'status.unknown': statusSample('future_status', {}, {}),
  'platform.error': {
    payload: envelope(
      'messages',
      {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        errors: [
          {
            code: 130429,
            title: 'Rate limit hit',
            message: 'Rate limit hit',
            error_data: { details: 'Cloud API message throughput has been reached.' },
            future_field: 'kept',
          },
        ],
      },
      ENTRY_TIME,
    ),
    group: 'platform',
    field: 'messages',
    key: undefined,
    occurredAt: AT_ENTRY,
    metadata: true,
    derived: {
      error: {
        code: 130429,
        title: 'Rate limit hit',
        message: 'Rate limit hit',
        details: 'Cloud API message throughput has been reached.',
        category: 'rate_limit',
        retryable: true,
        raw: {
          code: 130429,
          title: 'Rate limit hit',
          message: 'Rate limit hit',
          error_data: { details: 'Cloud API message throughput has been reached.' },
          future_field: 'kept',
        },
      },
    },
  },
  'template.status': fieldSample(
    'template',
    'message_template_status_update',
    `template.status:1689556908129832:APPROVED:${ENTRY_TIME}`,
    {
      event: 'APPROVED',
      message_template_id: 1689556908129832,
      message_template_name: 'order_confirmation',
      message_template_language: 'en_US',
      reason: 'NONE',
      message_template_category: 'UTILITY',
      future_field: 'kept',
    },
    {
      templateId: '1689556908129832',
      templateName: 'order_confirmation',
      language: 'en_US',
      event: 'APPROVED',
      reason: 'NONE',
    },
  ),
  'template.quality': fieldSample(
    'template',
    'message_template_quality_update',
    `template.quality:1689556908129832:YELLOW:${ENTRY_TIME}`,
    {
      message_template_id: 1689556908129832,
      message_template_name: 'order_confirmation',
      message_template_language: 'en_US',
      previous_quality_score: 'GREEN',
      new_quality_score: 'YELLOW',
      future_field: 'kept',
    },
    { templateId: '1689556908129832', previousScore: 'GREEN', newScore: 'YELLOW' },
  ),
  'template.category': fieldSample(
    'template',
    'template_category_update',
    `template.category:1689556908129832:MARKETING:${ENTRY_TIME}`,
    {
      message_template_id: 1689556908129832,
      message_template_name: 'order_confirmation',
      message_template_language: 'en_US',
      previous_category: 'UTILITY',
      new_category: 'MARKETING',
      future_field: 'kept',
    },
    {
      templateId: '1689556908129832',
      newCategory: 'MARKETING',
      previousCategory: 'UTILITY',
      correctCategory: undefined,
      effectiveAt: undefined,
    },
  ),
  'account.update': fieldSample(
    'account',
    'account_update',
    `account.update:${WABA}:ACCOUNT_VIOLATION:${ENTRY_TIME}`,
    {
      event: 'ACCOUNT_VIOLATION',
      violation_info: { violation_type: 'SPAM' },
      future_field: 'kept',
    },
    { event: 'ACCOUNT_VIOLATION' },
  ),
  'phone_number.quality': fieldSample(
    'phone_number',
    'phone_number_quality_update',
    `phone_number.quality:${WABA}:${DISPLAY}:THROUGHPUT_UPGRADE:${ENTRY_TIME}`,
    {
      display_phone_number: DISPLAY,
      event: 'THROUGHPUT_UPGRADE',
      current_limit: 'TIER_UNLIMITED',
      max_daily_conversations_per_business: 'TIER_UNLIMITED',
      future_field: 'kept',
    },
    { event: 'THROUGHPUT_UPGRADE' },
  ),
  'phone_number.name': fieldSample(
    'phone_number',
    'phone_number_name_update',
    `phone_number.name:${WABA}:${DISPLAY}:APPROVED:${ENTRY_TIME}`,
    {
      display_phone_number: DISPLAY,
      decision: 'APPROVED',
      requested_verified_name: 'Myna Test',
      rejection_reason: null,
      future_field: 'kept',
    },
    { decision: 'APPROVED', requestedName: 'Myna Test' },
  ),
  'phone_number.username': fieldSample(
    'phone_number',
    'business_username_updates',
    `phone_number.username:${WABA}:${DISPLAY}:approved:myna.test:${ENTRY_TIME}`,
    {
      display_phone_number: DISPLAY,
      username: 'myna.test',
      status: 'approved',
      future_field: 'kept',
    },
    { username: 'myna.test', status: 'approved', context: undefined },
  ),
  'change.unknown': fieldSample(
    'change',
    'flows',
    undefined,
    { event: 'FLOW_STATUS_CHANGE', flow_id: '1', future_field: 'kept' },
    {},
    'value',
  ),
  'user.preference': (() => {
    const item = {
      wa_id: USER,
      user_id: 'US.13491208655302741918',
      detail: 'User requested to stop marketing messages',
      category: 'marketing_messages',
      value: 'stop',
      timestamp: 1790000300,
      future_field: 'kept',
    };
    return {
      payload: envelope('user_preferences', {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        contacts: [CONTACT],
        user_preferences: [item],
      }),
      group: 'user',
      field: 'user_preferences',
      key: 'user.preference:US.13491208655302741918:marketing_messages:stop:1790000300',
      occurredAt: new Date(1790000300 * 1000),
      metadata: true,
      raw: { at: 'update', value: item },
      derived: {
        waId: USER,
        userId: 'US.13491208655302741918',
        user: identity('US.13491208655302741918', {
          userId: 'US.13491208655302741918',
          phone: USER,
          profileName: 'Test User',
        }),
        category: 'marketing_messages',
        preference: 'stop',
      },
    } satisfies Sample;
  })(),
};

/** An event's fields by name, for comparing them one by one. */
function fieldsOf(event: WebhookEvent): Record<string, unknown> {
  return event as unknown as Record<string, unknown>;
}

describe('events built from Meta payloads', () => {
  it('has a sample for every event name, in table order', () => {
    expect(Object.keys(SAMPLES)).toEqual([...WEBHOOK_EVENT_NAMES]);
  });

  it.each(WEBHOOK_EVENT_NAMES.map((name) => [name, SAMPLES[name]] as const))(
    'turns a %s payload into one event with every field derived',
    (name, sample) => {
      const { events, issues } = toWebhookEvents(sample.payload);
      expect(issues).toEqual([]);
      expect(events).toHaveLength(1);
      const event = events[0] as WebhookEvent;
      const fields = fieldsOf(event);

      // Name, group and key.
      expect(event.name).toBe(name);
      expect(groupOf(event.name)).toBe(sample.group);
      expect(event.key).toBe(sample.key);

      // Base fields: metadata only on the `messages` field, time from the item or the entry.
      expect(event.field).toBe(sample.field);
      expect(event.wabaId).toBe(WABA);
      expect(event.phoneNumberId).toBe(sample.metadata ? PHONE_NUMBER_ID : undefined);
      expect(event.displayPhoneNumber).toBe(sample.metadata ? DISPLAY : undefined);
      expect(event.occurredAt).toEqual(sample.occurredAt);

      // Derived fields: every one present, with the expected value, and no others.
      for (const [field, expected] of Object.entries(sample.derived)) {
        expect(fields[field], field).toStrictEqual(expected);
      }
      const expectedKeys = [
        ...BASE_KEYS,
        ...Object.keys(sample.derived),
        ...(sample.raw === undefined ? [] : [sample.raw.at]),
      ];
      expect(Object.keys(event).sort()).toEqual(expectedKeys.sort());

      // The object Meta sent is kept whole, unknown fields included.
      if (sample.raw !== undefined) {
        expect(fields[sample.raw.at]).toEqual(sample.raw.value);
        expect(fields[sample.raw.at]).toHaveProperty('future_field', 'kept');
      }
    },
  );

  it('keeps the unknown field of a classified error on its raw object', () => {
    const { events } = toWebhookEvents(SAMPLES['platform.error'].payload);
    expect(events[0]).toMatchObject({ error: { raw: { future_field: 'kept' } } });
  });

  it('puts message events in the message group and sets the kind in the name', () => {
    const names = WEBHOOK_EVENT_NAMES.filter((name) => name.startsWith('message.'));
    expect(names).toHaveLength(19);
    for (const name of names) {
      const { events } = toWebhookEvents(SAMPLES[name].payload);
      expect(events[0]?.name).toBe(name);
      expect(events[0]?.key?.startsWith('message:')).toBe(true);
    }
  });
});

describe('events of a user named by a business-scoped user id', () => {
  const USER_ID = 'US.4821093716550274';
  const USERNAME_CONTACT = {
    profile: { name: 'Test User', username: 'test.user' },
    user_id: USER_ID,
  };

  it('gives a message without a phone number its user id, and matches the contact by it', () => {
    const other = { profile: { name: 'Someone Else' }, user_id: 'US.1100000000000001' };
    const { events, issues } = toWebhookEvents(
      envelope('messages', {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        contacts: [other, USERNAME_CONTACT],
        messages: [
          {
            from_user_id: USER_ID,
            id: 'wamid.u1',
            timestamp: ITEM_TIME,
            type: 'text',
            text: { body: 'Hello' },
          },
        ],
      }),
    );
    expect(issues).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: 'message.text',
      key: 'message:wamid.u1',
      messageId: 'wamid.u1',
      fromUserId: USER_ID,
      contact: USERNAME_CONTACT,
      text: 'Hello',
    });
    expect(events[0]).toHaveProperty('from', undefined);
  });

  it('keeps both the phone number and the user id when Meta sends both', () => {
    const { events } = toWebhookEvents(
      envelope('messages', {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        contacts: [{ ...CONTACT, user_id: USER_ID }],
        messages: [
          {
            from: USER,
            from_user_id: USER_ID,
            id: 'wamid.u2',
            timestamp: ITEM_TIME,
            type: 'text',
            text: { body: 'Hi' },
          },
        ],
      }),
    );
    expect(events[0]).toMatchObject({
      from: USER,
      fromUserId: USER_ID,
      contact: { ...CONTACT, user_id: USER_ID },
    });
  });

  it('gives a status without a phone number its recipient user id, with the usual key', () => {
    const { events, issues } = toWebhookEvents(
      envelope('messages', {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        contacts: [USERNAME_CONTACT],
        statuses: [
          {
            id: 'wamid.out9',
            status: 'delivered',
            timestamp: ITEM_TIME,
            recipient_user_id: USER_ID,
          },
        ],
      }),
    );
    expect(issues).toEqual([]);
    expect(events[0]).toMatchObject({
      name: 'status.delivered',
      key: 'status:wamid.out9:delivered',
      recipientUserId: USER_ID,
    });
    expect(events[0]).toHaveProperty('recipientId', undefined);
  });

  it('keys a preference change without a wa_id by the user id', () => {
    const { events, issues } = toWebhookEvents(
      envelope('user_preferences', {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        contacts: [USERNAME_CONTACT],
        user_preferences: [
          {
            user_id: USER_ID,
            category: 'marketing_messages',
            value: 'stop',
            timestamp: 1790000300,
          },
        ],
      }),
    );
    expect(issues).toEqual([]);
    expect(events[0]).toMatchObject({
      name: 'user.preference',
      key: `user.preference:${USER_ID}:marketing_messages:stop:1790000300`,
      userId: USER_ID,
      preference: 'stop',
    });
    expect(events[0]).toHaveProperty('waId', undefined);
  });
});
