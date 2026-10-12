import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  AccountUpdateSchema,
  type BusinessUsernameUpdate,
  BusinessUsernameUpdateSchema,
  ConversationSchema,
  DELIVERY_STATUS_RANK,
  DELIVERY_STATUSES,
  type DeliveryStatus,
  INBOUND_MESSAGE_TYPES,
  type InboundContact,
  InboundContactSchema,
  type InboundMessage,
  InboundMessageSchema,
  isTerminalStatus,
  type MessageStatus,
  MessageStatusSchema,
  MessagesChangeValueSchema,
  nextStatus,
  PhoneNumberNameUpdateSchema,
  PhoneNumberQualityUpdateSchema,
  PricingSchema,
  ReferralSchema,
  TemplateCategoryUpdateSchema,
  TemplateQualityUpdateSchema,
  TemplateStatusUpdateSchema,
  type UserPreferencesUpdate,
  UserPreferencesUpdateSchema,
  WEBHOOK_FIELDS,
  type WebhookChange,
  WebhookChangeSchema,
  WebhookErrorSchema,
  WebhookMetadataSchema,
  WebhookPayloadSchema,
} from '../src/index.js';

// Samples follow the shapes on Meta's webhook reference pages, with synthetic
// values. Each carries at least one field the schemas do not name, which must
// survive parsing.

const WABA_ID = '200000000000001';
const METADATA = { display_phone_number: '15550000000', phone_number_id: '100000000000001' };
const USER = '15550001111';
const CONTACT = { profile: { name: 'Test User' }, wa_id: USER, identity_key_hash: 'c2FtcGxl' };
const WAMID = 'wamid.sample1';
/** A business-scoped user id: a country code, a period and an opaque number. */
const USER_ID = 'US.4821093716550274';
/** A parent business-scoped user id, sent when the business has them enabled. */
const PARENT_USER_ID = 'US.ENT.7730215948862031';
/** The user's business-scoped user id before a phone number change. */
const PREVIOUS_USER_ID = 'US.1958274630019284';
const PREVIOUS_PARENT_USER_ID = 'US.ENT.3302819475561208';
/** A user who adopted a username and whose phone number Meta leaves out. */
const USERNAME_CONTACT = {
  profile: { name: 'Test User', username: 'test.user' },
  user_id: USER_ID,
};
/** The same user, for a business with parent business-scoped user ids enabled. */
const PARENT_CONTACT = { ...USERNAME_CONTACT, parent_user_id: PARENT_USER_ID };

function payload(field: string, value: unknown, time?: number) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: WABA_ID, ...(time === undefined ? {} : { time }), changes: [{ value, field }] }],
  };
}

function inbound(message: Record<string, unknown>) {
  return payload('messages', {
    messaging_product: 'whatsapp',
    metadata: METADATA,
    contacts: [CONTACT],
    messages: [{ from: USER, id: WAMID, timestamp: '1790000000', ...message }],
  });
}

function status(item: Record<string, unknown>) {
  return payload('messages', {
    messaging_product: 'whatsapp',
    metadata: METADATA,
    statuses: [{ id: WAMID, timestamp: '1790000100', recipient_id: USER, ...item }],
  });
}

const MEDIA = { mime_type: 'image/jpeg', sha256: 'c2hhMjU2', id: '300000000000001' };
const MEDIA_URL = 'https://media.invalid/1';
const REFERRAL = {
  source_url: 'https://ad.invalid/1',
  source_id: '120000000000001',
  source_type: 'ad',
  body: 'Ad text',
  headline: 'Ad headline',
  media_type: 'image',
  image_url: 'https://ad.invalid/1.jpg',
  ctwa_clid: 'sample-click-id',
  welcome_message: { text: 'Hello!' },
};
const ERROR = {
  code: 131047,
  title: 'Re-engagement message',
  message: 'Re-engagement message',
  error_data: { details: 'More than 24 hours have passed since the recipient last replied.' },
  href: '/docs/whatsapp/cloud-api/support/error-codes/',
};
const PRICING = {
  billable: true,
  pricing_model: 'PMP',
  type: 'regular',
  category: 'utility',
  future_flag: 1,
};

const INBOUND_SAMPLES: ReadonlyArray<[string, unknown]> = [
  ['text', inbound({ type: 'text', text: { body: 'Hello', future: 'x' }, group_id: 'g1' })],
  [
    'text with a referral and a product context',
    inbound({
      type: 'text',
      text: { body: 'Is this still available?' },
      referral: { ...REFERRAL, future_ad_field: true },
      context: {
        from: '15550000000',
        id: 'wamid.sample0',
        referred_product: { catalog_id: '1', product_retailer_id: 'sku-1' },
      },
    }),
  ],
  [
    'image',
    inbound({
      type: 'image',
      image: { caption: 'A photo', ...MEDIA, url: MEDIA_URL },
      context: { forwarded: true },
    }),
  ],
  [
    'video',
    inbound({ type: 'video', video: { ...MEDIA, mime_type: 'video/mp4', url: MEDIA_URL } }),
  ],
  ['audio', inbound({ type: 'audio', audio: { ...MEDIA, mime_type: 'audio/ogg', voice: true } })],
  [
    'document',
    inbound({
      type: 'document',
      document: { caption: 'Invoice', filename: 'invoice.pdf', ...MEDIA, url: MEDIA_URL },
    }),
  ],
  ['sticker', inbound({ type: 'sticker', sticker: { ...MEDIA, animated: false } })],
  ['reaction', inbound({ type: 'reaction', reaction: { message_id: 'wamid.out1', emoji: '👍' } })],
  ['reaction removed', inbound({ type: 'reaction', reaction: { message_id: 'wamid.out1' } })],
  [
    'location',
    inbound({
      type: 'location',
      location: { address: '1 Sample Road', latitude: 51.5, longitude: -0.12, name: 'Office' },
    }),
  ],
  [
    'contacts',
    inbound({
      type: 'contacts',
      contacts: [
        {
          name: { formatted_name: 'Sample Person', first_name: 'Sample' },
          phones: [{ phone: '+1 555 000 2222', wa_id: '15550002222', type: 'MOBILE' }],
          emails: [{ email: 'sample@example.invalid', type: 'WORK' }],
          org: { company: 'Sample Ltd' },
          birthday: '2000-01-01',
        },
      ],
    }),
  ],
  [
    'button',
    inbound({
      type: 'button',
      button: { payload: 'yes', text: 'Yes' },
      context: { from: '15550000000', id: 'wamid.out1' },
    }),
  ],
  [
    'interactive button_reply',
    inbound({
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Yes' } },
      context: { from: '15550000000', id: 'wamid.out1' },
    }),
  ],
  [
    'interactive list_reply',
    inbound({
      type: 'interactive',
      interactive: {
        type: 'list_reply',
        list_reply: { id: 'r1', title: 'Row', description: 'First row' },
      },
    }),
  ],
  [
    'interactive nfm_reply (flow)',
    inbound({
      type: 'interactive',
      interactive: {
        type: 'nfm_reply',
        nfm_reply: { name: 'flow', body: 'Sent', response_json: '{"flow_token":"t-1"}' },
      },
      context: { from: '15550000000', id: 'wamid.out1' },
    }),
  ],
  [
    'order',
    inbound({
      type: 'order',
      order: {
        catalog_id: '1',
        text: 'Please deliver',
        product_items: [
          { product_retailer_id: 'sku-1', quantity: 2, item_price: 9.5, currency: 'USD' },
        ],
      },
    }),
  ],
  [
    'system',
    inbound({
      type: 'system',
      system: { body: 'User changed number', wa_id: '15550003333', type: 'user_changed_number' },
    }),
  ],
  [
    'unsupported',
    inbound({
      type: 'unsupported',
      errors: [{ code: 131051, title: 'Message type unknown', error_data: { details: 'x' } }],
      unsupported: { type: 'poll' },
    }),
  ],
  [
    'edit',
    inbound({
      type: 'edit',
      edit: {
        original_message_id: 'wamid.sample0',
        message: { type: 'text', text: { body: 'Edited' } },
      },
    }),
  ],
  ['revoke', inbound({ type: 'revoke', revoke: { original_message_id: 'wamid.sample0' } })],
  [
    'text with a business-scoped user id next to the phone number',
    inbound({ type: 'text', text: { body: 'Hello' }, from_user_id: USER_ID }),
  ],
  [
    'text from a user named by business-scoped user ids only, parent id included',
    payload('messages', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [PARENT_CONTACT],
      messages: [
        {
          from_user_id: USER_ID,
          from_parent_user_id: PARENT_USER_ID,
          id: WAMID,
          timestamp: '1790000000',
          type: 'text',
          text: { body: 'Hello' },
        },
      ],
    }),
  ],
  [
    'system: the user changed number, new number shared',
    inbound({
      type: 'system',
      system: {
        body: 'User changed from 15550001111 to 15550003333',
        wa_id: '15550003333',
        user_id: USER_ID,
        previous_user_id: PREVIOUS_USER_ID,
        type: 'user_changed_number',
      },
    }),
  ],
  [
    'system: the user changed number, only the new user id shared',
    inbound({
      type: 'system',
      system: {
        body: `User changed from ${PREVIOUS_USER_ID} to ${USER_ID}`,
        user_id: USER_ID,
        previous_user_id: PREVIOUS_USER_ID,
        parent_user_id: PARENT_USER_ID,
        previous_parent_user_id: PREVIOUS_PARENT_USER_ID,
        type: 'user_changed_user_id',
      },
    }),
  ],
  [
    'text from a user named by the business-scoped user id only',
    payload('messages', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [USERNAME_CONTACT],
      messages: [
        {
          from_user_id: USER_ID,
          id: WAMID,
          timestamp: '1790000000',
          type: 'text',
          text: { body: 'Hello' },
        },
      ],
    }),
  ],
];

const STATUS_SAMPLES: ReadonlyArray<[string, unknown]> = [
  [
    'sent',
    status({
      status: 'sent',
      biz_opaque_callback_data: 'order-1',
      conversation: { id: 'c1', expiration_timestamp: '1790086400', origin: { type: 'service' } },
      pricing: PRICING,
      recipient_identity_key_hash: 'c2FtcGxl',
    }),
  ],
  ['delivered', status({ status: 'delivered', pricing: PRICING })],
  ['read', status({ status: 'read' })],
  ['played', status({ status: 'played' })],
  ['failed', status({ status: 'failed', errors: [ERROR] })],
  ['deleted', status({ status: 'deleted' })],
  [
    'sent to a group',
    status({ status: 'sent', recipient_type: 'group', recipient_participant_id: USER }),
  ],
  [
    'delivered, with the recipient in contacts and parent ids',
    payload('messages', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [{ ...PARENT_CONTACT, wa_id: USER }],
      statuses: [
        {
          id: WAMID,
          status: 'delivered',
          timestamp: '1790000100',
          recipient_id: USER,
          recipient_user_id: USER_ID,
          recipient_parent_user_id: PARENT_USER_ID,
          recipient_type: 'individual',
          pricing: PRICING,
        },
      ],
    }),
  ],
  [
    'delivered to a business-scoped user id, without the phone number',
    payload('messages', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [PARENT_CONTACT],
      statuses: [
        {
          id: WAMID,
          status: 'delivered',
          timestamp: '1790000100',
          recipient_user_id: USER_ID,
          recipient_parent_user_id: PARENT_USER_ID,
        },
      ],
    }),
  ],
  [
    'failed for a message sent to a phone number, without contacts or user id',
    status({ status: 'failed', errors: [{ ...ERROR, code: 131049 }] }),
  ],
  [
    'delivered to a user named by the business-scoped user id only',
    payload('messages', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [USERNAME_CONTACT],
      statuses: [
        { id: WAMID, status: 'delivered', timestamp: '1790000100', recipient_user_id: USER_ID },
      ],
    }),
  ],
];

const FIELD_SAMPLES: ReadonlyArray<[string, unknown]> = [
  [
    'value.errors',
    payload('messages', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      errors: [{ ...ERROR, code: 131000 }],
    }),
  ],
  [
    'message_template_status_update',
    payload(
      'message_template_status_update',
      {
        event: 'REJECTED',
        message_template_id: 400000000000001,
        message_template_name: 'order_update',
        message_template_language: 'en_US',
        reason: 'INVALID_FORMAT',
        message_template_category: 'UTILITY',
        rejection_info: { reason: 'x', recommendation: 'y' },
      },
      1790000000,
    ),
  ],
  [
    'message_template_quality_update',
    payload(
      'message_template_quality_update',
      {
        previous_quality_score: 'GREEN',
        new_quality_score: 'YELLOW',
        message_template_id: 400000000000001,
        message_template_name: 'order_update',
        message_template_language: 'en_US',
      },
      1790000000,
    ),
  ],
  [
    'template_category_update (notice)',
    payload(
      'template_category_update',
      {
        message_template_id: 400000000000001,
        message_template_name: 'order_update',
        message_template_language: 'en_US',
        correct_category: 'MARKETING',
        new_category: 'UTILITY',
        category_update_timestamp: 1790086400,
      },
      1790000000,
    ),
  ],
  [
    'template_category_update (done)',
    payload(
      'template_category_update',
      {
        message_template_id: 400000000000001,
        previous_category: 'UTILITY',
        new_category: 'MARKETING',
      },
      1790086400,
    ),
  ],
  [
    'account_update',
    payload(
      'account_update',
      {
        event: 'ACCOUNT_RESTRICTION',
        restriction_info: [
          { restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING', expiration: 1790086400 },
        ],
      },
      1790000000,
    ),
  ],
  [
    'phone_number_quality_update',
    payload(
      'phone_number_quality_update',
      {
        display_phone_number: '15550000000',
        event: 'THROUGHPUT_UPGRADE',
        current_limit: 'TIER_2K',
        max_daily_conversations_per_business: 'TIER_2K',
      },
      1790000000,
    ),
  ],
  [
    'phone_number_name_update',
    payload(
      'phone_number_name_update',
      {
        display_phone_number: '15550000000',
        decision: 'APPROVED',
        requested_verified_name: 'Myna Test',
        rejection_reason: null,
      },
      1790000000,
    ),
  ],
  [
    'user_preferences',
    payload('user_preferences', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [CONTACT],
      user_preferences: [
        {
          wa_id: USER,
          detail: 'User requested to stop marketing messages',
          category: 'marketing_messages',
          value: 'stop',
          timestamp: 1790000000,
        },
      ],
    }),
  ],
  [
    'business_username_updates (approved)',
    payload(
      'business_username_updates',
      { display_phone_number: '15550000000', username: 'myna.test', status: 'approved' },
      1790000000,
    ),
  ],
  [
    'business_username_updates (reserved)',
    payload(
      'business_username_updates',
      { display_phone_number: '15550000000', username: 'myna.test', status: 'reserved' },
      1790000000,
    ),
  ],
  [
    'business_username_updates (deleted, without the username)',
    payload(
      'business_username_updates',
      { display_phone_number: '15550000000', status: 'deleted' },
      1790000000,
    ),
  ],
  [
    'business_username_updates (deleted after a revocation)',
    payload(
      'business_username_updates',
      { display_phone_number: '15550000000', status: 'deleted', context: 'revoked' },
      1790000000,
    ),
  ],
  [
    'business_username_updates (a status Meta has not documented yet)',
    payload(
      'business_username_updates',
      { display_phone_number: '15550000000', username: 'myna.test', status: 'future_status' },
      1790000000,
    ),
  ],
  [
    'user_preferences of a user named by business-scoped user ids only, parent id included',
    payload('user_preferences', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [PARENT_CONTACT],
      user_preferences: [
        {
          user_id: USER_ID,
          parent_user_id: PARENT_USER_ID,
          detail: 'User requested to stop marketing messages',
          category: 'marketing_messages',
          value: 'stop',
          timestamp: 1790000000,
        },
      ],
    }),
  ],
  [
    'user_preferences of a user named by the business-scoped user id only',
    payload('user_preferences', {
      messaging_product: 'whatsapp',
      metadata: METADATA,
      contacts: [USERNAME_CONTACT],
      user_preferences: [
        {
          user_id: USER_ID,
          category: 'marketing_messages',
          value: 'resume',
          timestamp: 1790000000,
        },
      ],
    }),
  ],
];

/** Adds `future_field` to every object in a sample, the root included. */
function withUnknownFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withUnknownFields);
  if (typeof value === 'object' && value !== null) {
    return {
      ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withUnknownFields(v)])),
      future_field: { kept: true },
    };
  }
  return value;
}

/** The issue paths of a failed parse. */
function issuePaths(result: {
  success: boolean;
  error?: { issues: Array<{ path: PropertyKey[] }> };
}) {
  return (result.error?.issues ?? []).map((issue) => issue.path);
}

describe('webhook constants', () => {
  it('list the typed fields, message types and statuses in order', () => {
    expect(WEBHOOK_FIELDS).toEqual([
      'messages',
      'message_template_status_update',
      'message_template_quality_update',
      'template_category_update',
      'account_update',
      'phone_number_quality_update',
      'phone_number_name_update',
      'business_username_updates',
      'user_preferences',
    ]);
    expect(INBOUND_MESSAGE_TYPES).toEqual([
      'text',
      'image',
      'video',
      'audio',
      'document',
      'sticker',
      'reaction',
      'location',
      'contacts',
      'button',
      'interactive',
      'order',
      'system',
      'unsupported',
      'edit',
      'revoke',
    ]);
    expect(DELIVERY_STATUSES).toEqual(['sent', 'delivered', 'read', 'played', 'failed', 'deleted']);
  });

  it('rank forward statuses in order, with the terminal ones on top', () => {
    expect(DELIVERY_STATUS_RANK).toEqual({
      sent: 1,
      delivered: 2,
      read: 3,
      played: 4,
      failed: 5,
      deleted: 5,
    });
  });
});

describe('WebhookPayloadSchema', () => {
  it.each([...INBOUND_SAMPLES, ...STATUS_SAMPLES, ...FIELD_SAMPLES])(
    'parses a %s payload unchanged',
    (_name, sample) => {
      expect(WebhookPayloadSchema.parse(sample)).toEqual(sample);
    },
  );

  it.each([...INBOUND_SAMPLES, ...STATUS_SAMPLES, ...FIELD_SAMPLES])(
    'keeps fields it does not name in a %s payload',
    (_name, sample) => {
      const extended = withUnknownFields(sample);
      expect(WebhookPayloadSchema.parse(extended)).toEqual(extended);
    },
  );

  it('accepts an entry without time', () => {
    const [, sample] = FIELD_SAMPLES[0] ?? [];
    expect(WebhookPayloadSchema.safeParse(sample).success).toBe(true);
    expect(WebhookPayloadSchema.safeParse(payload('account_update', { event: 'X' })).success).toBe(
      true,
    );
  });

  it('accepts a template id as a number or a string', () => {
    for (const id of [400000000000001, '400000000000001']) {
      const result = WebhookPayloadSchema.safeParse(
        payload('message_template_status_update', { event: 'APPROVED', message_template_id: id }),
      );
      expect(result.success).toBe(true);
    }
  });

  it('requires the envelope fields', () => {
    expect(issuePaths(WebhookPayloadSchema.safeParse({ entry: [] }))).toEqual([['object']]);
    expect(
      issuePaths(
        WebhookPayloadSchema.safeParse({ object: 'x', entry: [{ changes: [{ field: 'x' }] }] }),
      ),
    ).toEqual([
      ['entry', 0, 'id'],
      ['entry', 0, 'changes', 0, 'value'],
    ]);
  });
});

describe('fallback branches', () => {
  it('parse a message of an undocumented type', () => {
    const sample = inbound({ type: 'future_type', future_type: { anything: 1 } });
    expect(WebhookPayloadSchema.parse(sample)).toEqual(sample);
  });

  it('parse an interactive reply of an undocumented type', () => {
    const sample = inbound({ type: 'interactive', interactive: { type: 'future_reply' } });
    expect(WebhookPayloadSchema.parse(sample)).toEqual(sample);
  });

  it('parse a status outside the documented set', () => {
    const sample = status({ status: 'future_status' });
    expect(WebhookPayloadSchema.parse(sample)).toEqual(sample);
  });

  it('parse a change of a field Myna does not type, keeping its value', () => {
    const sample = payload('flows', { event: 'FLOW_STATUS_CHANGE', flow_id: '1' }, 1790000000);
    expect(WebhookPayloadSchema.parse(sample)).toEqual(sample);
    expect(WebhookChangeSchema.parse({ field: 'flows', value: 'x' })).toEqual({
      field: 'flows',
      value: 'x',
    });
  });

  it('still need the common message fields', () => {
    expect(
      issuePaths(
        InboundMessageSchema.safeParse({ type: 'future_type', from: USER, timestamp: '1' }),
      ),
    ).toEqual([['id']]);
    expect(
      issuePaths(InboundMessageSchema.safeParse({ id: 'w', from: USER, timestamp: '1' })),
    ).toEqual([['type']]);
    expect(InboundMessageSchema.safeParse('not an object').success).toBe(false);
  });
});

describe('documented discriminators with a broken body', () => {
  it('fail at the missing field instead of parsing as the fallback', () => {
    const result = WebhookPayloadSchema.safeParse(inbound({ type: 'text', text: {} }));
    expect(issuePaths(result)).toEqual([
      ['entry', 0, 'changes', 0, 'value', 'messages', 0, 'text', 'body'],
    ]);
  });

  it.each([
    [
      'image without a media id',
      { type: 'image', image: { mime_type: 'image/png' } },
      ['image', 'id'],
    ],
    [
      'reaction without the message id',
      { type: 'reaction', reaction: {} },
      ['reaction', 'message_id'],
    ],
    [
      'location without a longitude',
      { type: 'location', location: { latitude: 1 } },
      ['location', 'longitude'],
    ],
    ['contacts without the cards', { type: 'contacts' }, ['contacts']],
    ['button without its text', { type: 'button', button: { payload: 'p' } }, ['button', 'text']],
    [
      'button reply without a title',
      { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'b' } } },
      ['interactive', 'button_reply', 'title'],
    ],
    [
      'list reply without an id',
      { type: 'interactive', interactive: { type: 'list_reply', list_reply: { title: 't' } } },
      ['interactive', 'list_reply', 'id'],
    ],
    [
      'flow reply without response_json',
      { type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow' } } },
      ['interactive', 'nfm_reply', 'response_json'],
    ],
    [
      'interactive without a type',
      { type: 'interactive', interactive: {} },
      ['interactive', 'type'],
    ],
    ['edit without the original id', { type: 'edit', edit: {} }, ['edit', 'original_message_id']],
    [
      'revoke without the original id',
      { type: 'revoke', revoke: {} },
      ['revoke', 'original_message_id'],
    ],
  ])('%s', (_name, body, path) => {
    const result = InboundMessageSchema.safeParse({
      from: USER,
      id: WAMID,
      timestamp: '1',
      ...body,
    });
    expect(issuePaths(result)).toEqual([path]);
  });

  it('fail a documented status without its id', () => {
    const result = MessageStatusSchema.safeParse({
      status: 'read',
      timestamp: '1',
      recipient_id: USER,
    });
    expect(issuePaths(result)).toEqual([['id']]);
  });

  it('fail a documented field whose value lacks what Myna relies on', () => {
    expect(
      issuePaths(WebhookChangeSchema.safeParse({ field: 'messages', value: { messages: [] } })),
    ).toEqual([['value', 'metadata']]);
    expect(
      issuePaths(
        WebhookChangeSchema.safeParse({
          field: 'message_template_quality_update',
          value: { message_template_id: 1 },
        }),
      ),
    ).toEqual([['value', 'new_quality_score']]);
  });
});

describe('statuses', () => {
  it('parse without pricing, conversation or errors', () => {
    const item = { id: WAMID, status: 'delivered', timestamp: '1', recipient_id: USER };
    expect(MessageStatusSchema.parse(item)).toEqual(item);
  });
});

describe('item schemas', () => {
  it.each([
    ['WebhookMetadataSchema', WebhookMetadataSchema, METADATA, ['phone_number_id']],
    ['InboundContactSchema', InboundContactSchema, CONTACT, undefined],
    ['ReferralSchema', ReferralSchema, REFERRAL, undefined],
    ['WebhookErrorSchema', WebhookErrorSchema, ERROR, ['code']],
    ['PricingSchema', PricingSchema, PRICING, undefined],
    [
      'ConversationSchema',
      ConversationSchema,
      { id: 'c1', origin: { type: 'service' } },
      undefined,
    ],
    [
      'MessagesChangeValueSchema',
      MessagesChangeValueSchema,
      { metadata: METADATA, statuses: [] },
      ['metadata'],
    ],
    [
      'TemplateStatusUpdateSchema',
      TemplateStatusUpdateSchema,
      { event: 'APPROVED', message_template_id: 1 },
      ['message_template_id'],
    ],
    [
      'TemplateQualityUpdateSchema',
      TemplateQualityUpdateSchema,
      { message_template_id: '1', new_quality_score: 'RED' },
      ['new_quality_score'],
    ],
    [
      'TemplateCategoryUpdateSchema',
      TemplateCategoryUpdateSchema,
      { message_template_id: 1, new_category: 'MARKETING' },
      ['new_category'],
    ],
    ['AccountUpdateSchema', AccountUpdateSchema, { event: 'ACCOUNT_DELETED' }, ['event']],
    [
      'PhoneNumberQualityUpdateSchema',
      PhoneNumberQualityUpdateSchema,
      { event: 'ONBOARDING' },
      ['event'],
    ],
    [
      'PhoneNumberNameUpdateSchema',
      PhoneNumberNameUpdateSchema,
      { decision: 'PENDING' },
      ['decision'],
    ],
    [
      'BusinessUsernameUpdateSchema',
      BusinessUsernameUpdateSchema,
      { display_phone_number: '15550000000', status: 'deleted' },
      ['status'],
    ],
    [
      'UserPreferencesUpdateSchema',
      UserPreferencesUpdateSchema,
      { user_preferences: [{ wa_id: USER, category: 'marketing_messages', value: 'resume' }] },
      ['user_preferences'],
    ],
  ] as const)(
    '%s parses a sample and names what it requires',
    (_name, schema, sample, required) => {
      expect(schema.parse(sample)).toEqual(sample);
      expect(schema.parse({ ...sample, future_field: 1 })).toEqual({ ...sample, future_field: 1 });
      if (required !== undefined) {
        const [key] = required;
        const { [key]: _removed, ...rest } = sample as Record<string, unknown>;
        expect(issuePaths(schema.safeParse(rest))).toEqual([[key]]);
      }
    },
  );
});

describe('users named by a business-scoped user id', () => {
  it('parse a message, a contact, a status and a preference without the phone number', () => {
    const message = { from_user_id: USER_ID, id: WAMID, timestamp: '1', type: 'reaction' };
    const reaction = { ...message, reaction: { message_id: 'wamid.sample0', emoji: '👍' } };
    expect(InboundMessageSchema.parse(reaction)).toEqual(reaction);
    expect(InboundContactSchema.parse(USERNAME_CONTACT)).toEqual(USERNAME_CONTACT);
    const update = { id: WAMID, status: 'read', timestamp: '1', recipient_user_id: USER_ID };
    expect(MessageStatusSchema.parse(update)).toEqual(update);
    const preferences = {
      user_preferences: [{ user_id: USER_ID, category: 'marketing_messages', value: 'stop' }],
    };
    expect(UserPreferencesUpdateSchema.parse(preferences)).toEqual(preferences);
  });

  it('type the phone number as optional and the user id as an optional string', () => {
    expectTypeOf<InboundMessage['from']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<InboundMessage['from_user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<InboundContact['wa_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<InboundContact['user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<MessageStatus['recipient_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<MessageStatus['recipient_user_id']>().toEqualTypeOf<string | undefined>();
    type Preference = UserPreferencesUpdate['user_preferences'][number];
    expectTypeOf<Preference['wa_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Preference['user_id']>().toEqualTypeOf<string | undefined>();
  });
});

describe('parent business-scoped user ids', () => {
  it('are kept on contacts, messages, statuses and preferences', () => {
    const [, sample] =
      INBOUND_SAMPLES.find(([name]) => name.startsWith('text from a user named by')) ?? [];
    const parsed = WebhookPayloadSchema.parse(sample);
    const change = parsed.entry[0]?.changes[0] as Extract<WebhookChange, { field: 'messages' }>;
    expect(change.value.contacts?.[0]).toEqual(PARENT_CONTACT);
    expect(change.value.messages?.[0]).toMatchObject({
      from_user_id: USER_ID,
      from_parent_user_id: PARENT_USER_ID,
    });
    expect(change.value.messages?.[0]).not.toHaveProperty('from');

    const update = {
      id: WAMID,
      status: 'read',
      timestamp: '1',
      recipient_user_id: USER_ID,
      recipient_parent_user_id: PARENT_USER_ID,
    };
    expect(MessageStatusSchema.parse(update)).toEqual(update);
    const preferences = {
      user_preferences: [
        {
          user_id: USER_ID,
          parent_user_id: PARENT_USER_ID,
          category: 'marketing_messages',
          value: 'stop',
        },
      ],
    };
    expect(UserPreferencesUpdateSchema.parse(preferences)).toEqual(preferences);
  });

  it('are typed as optional strings', () => {
    expectTypeOf<InboundContact['parent_user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<InboundMessage['from_parent_user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<MessageStatus['recipient_parent_user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<MessageStatus['recipient_type']>().toEqualTypeOf<string | undefined>();
    type Preference = UserPreferencesUpdate['user_preferences'][number];
    expectTypeOf<Preference['parent_user_id']>().toEqualTypeOf<string | undefined>();
  });
});

describe('statuses and their contacts', () => {
  it('parse a change whose statuses come with the recipient in contacts', () => {
    const [, sample] =
      STATUS_SAMPLES.find(([name]) => name.startsWith('delivered, with the recipient')) ?? [];
    const parsed = WebhookPayloadSchema.parse(sample);
    const change = parsed.entry[0]?.changes[0] as Extract<WebhookChange, { field: 'messages' }>;
    expect(change.value.contacts?.[0]).toMatchObject({ wa_id: USER, user_id: USER_ID });
    expect(change.value.statuses?.[0]).toMatchObject({
      recipient_type: 'individual',
      recipient_user_id: USER_ID,
    });
  });

  it('parse a failed status of a message sent to a phone number, which has no user id', () => {
    const failed = { id: WAMID, status: 'failed', timestamp: '1', recipient_id: USER };
    expect(MessageStatusSchema.parse(failed)).toEqual(failed);
    expect(MessagesChangeValueSchema.parse({ metadata: METADATA, statuses: [failed] })).toEqual({
      metadata: METADATA,
      statuses: [failed],
    });
  });

  it('keep the group recipient type as sent', () => {
    const update = { id: WAMID, status: 'read', timestamp: '1', recipient_id: 'g1' };
    const group = { ...update, recipient_type: 'group' };
    expect(MessageStatusSchema.parse(group)).toEqual(group);
  });
});

describe('system messages for a changed phone number', () => {
  type System = NonNullable<Extract<InboundMessage, { type: 'system' }>['system']>;

  it.each([
    [
      'user_changed_number, with the new number',
      {
        wa_id: '15550003333',
        user_id: USER_ID,
        previous_user_id: PREVIOUS_USER_ID,
        type: 'user_changed_number',
      },
    ],
    [
      'user_changed_user_id, without a number',
      {
        user_id: USER_ID,
        previous_user_id: PREVIOUS_USER_ID,
        parent_user_id: PARENT_USER_ID,
        previous_parent_user_id: PREVIOUS_PARENT_USER_ID,
        type: 'user_changed_user_id',
      },
    ],
  ])('parse %s, keeping every id', (_name, system) => {
    const message = { from: USER, id: WAMID, timestamp: '1', type: 'system', system };
    const parsed = InboundMessageSchema.parse(message) as Extract<
      InboundMessage,
      { type: 'system' }
    >;
    expect(parsed.system).toEqual(system);
    expect(parsed).toEqual(message);
  });

  it('type every id of the change as an optional string', () => {
    expectTypeOf<System['wa_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<System['user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<System['parent_user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<System['previous_user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<System['previous_parent_user_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<System['type']>().toEqualTypeOf<string | undefined>();
  });
});

describe('business_username_updates', () => {
  type UsernameChange = Extract<WebhookChange, { field: 'business_username_updates' }>;

  it('parses through its own branch, typed as BusinessUsernameUpdate', () => {
    expectTypeOf<UsernameChange['value']>().toEqualTypeOf<BusinessUsernameUpdate>();
    const value = { display_phone_number: '15550000000', status: 'deleted', context: 'revoked' };
    const change = WebhookChangeSchema.parse({ field: 'business_username_updates', value });
    expect(change).toEqual({ field: 'business_username_updates', value });
  });

  it('needs the display number and the status, unlike a field Myna does not type', () => {
    expect(
      issuePaths(
        WebhookChangeSchema.safeParse({
          field: 'business_username_updates',
          value: { username: 'myna.test' },
        }),
      ),
    ).toEqual([
      ['value', 'display_phone_number'],
      ['value', 'status'],
    ]);
  });

  it('types the username and context as optional strings and the status as a string', () => {
    expectTypeOf<BusinessUsernameUpdate['username']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<BusinessUsernameUpdate['context']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<BusinessUsernameUpdate['status']>().toEqualTypeOf<string>();
    expectTypeOf<BusinessUsernameUpdate['display_phone_number']>().toEqualTypeOf<string>();
  });
});

describe('fields Meta sends on media objects and contact cards', () => {
  type Documented<T extends 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'contacts'> =
    Extract<InboundMessage, { type: T }>;
  const envelope = { from: USER, id: WAMID, timestamp: '1' };

  it('keep the short-lived url of an inbound media object', () => {
    const url = 'https://media.example.invalid/1';
    const message = { ...envelope, type: 'image', image: { ...MEDIA, url } };
    const parsed = InboundMessageSchema.parse(message) as Documented<'image'>;
    expect(parsed.image.url).toBe(url);
    expect(parsed).toEqual(message);
  });

  it('type the url of every kind of media message as an optional string', () => {
    expectTypeOf<Documented<'image'>['image']['url']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Documented<'video'>['video']['url']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Documented<'audio'>['audio']['url']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Documented<'document'>['document']['url']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Documented<'sticker'>['sticker']['url']>().toEqualTypeOf<string | undefined>();
  });

  it('keep the vcard and origin of a contact card, leaving its phones as they are', () => {
    const vcard = Buffer.from(
      'BEGIN:VCARD\nVERSION:3.0\nFN:Test User\nTEL;type=CELL:+15550001111\nEND:VCARD',
    ).toString('base64');
    const phones = [{ phone: '+1 555 000 1111', wa_id: USER, type: 'CELL' }];
    const card = { name: { formatted_name: 'Test User' }, phones, vcard, origin: 'other' };
    const message = { ...envelope, type: 'contacts', contacts: [card] };
    const parsed = InboundMessageSchema.parse(message) as Documented<'contacts'>;
    const [parsedCard] = parsed.contacts;
    expect(parsedCard?.vcard).toBe(vcard);
    expect(parsedCard?.origin).toBe('other');
    expect(parsedCard?.phones).toEqual(phones);
    expect(parsed).toEqual(message);
  });

  it('type the vcard and origin of a contact card as optional strings', () => {
    type Card = Documented<'contacts'>['contacts'][number];
    expectTypeOf<Card['vcard']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Card['origin']>().toEqualTypeOf<string | undefined>();
  });
});

describe('InboundMessage', () => {
  it('narrows to a documented type with Extract', () => {
    type Image = Extract<InboundMessage, { type: 'image' }>;
    expectTypeOf<Image['image']['id']>().toEqualTypeOf<string>();
    type Reply = Extract<InboundMessage, { type: 'interactive' }>['interactive'];
    expectTypeOf<
      Extract<Reply, { type: 'list_reply' }>['list_reply']['id']
    >().toEqualTypeOf<string>();
  });
});

describe('nextStatus', () => {
  const CURRENT = [undefined, ...DELIVERY_STATUSES] as const;
  const INCOMING = [...DELIVERY_STATUSES, 'bogus'] as const;

  /** The status rule, stated independently of the implementation's rank table. */
  function expected(current: DeliveryStatus | undefined, incoming: string) {
    const order = ['sent', 'delivered', 'read', 'played'];
    const terminal = ['failed', 'deleted'];
    if (!order.includes(incoming) && !terminal.includes(incoming)) return current;
    if (current === undefined) return incoming;
    if (terminal.includes(current)) return current;
    if (terminal.includes(incoming)) return incoming;
    return order.indexOf(incoming) > order.indexOf(current) ? incoming : current;
  }

  const pairs = CURRENT.flatMap((current) =>
    INCOMING.map((incoming) => [current, incoming] as const),
  );

  it('covers every pair of a current and an incoming status', () => {
    expect(pairs).toHaveLength(49);
  });

  it.each(pairs)('from %s, taking %s', (current, incoming) => {
    expect(nextStatus(current, incoming)).toBe(expected(current, incoming));
  });

  it('never lets a late sent overwrite read', () => {
    expect(nextStatus('read', 'sent')).toBe('read');
    expect(nextStatus('played', 'read')).toBe('played');
  });

  it('keeps whichever of failed and deleted came first', () => {
    expect(nextStatus('failed', 'deleted')).toBe('failed');
    expect(nextStatus('deleted', 'failed')).toBe('deleted');
  });

  it('gives the same result for every arrival order', () => {
    const permutations = <T>(items: ReadonlyArray<T>): T[][] =>
      items.length <= 1
        ? [[...items]]
        : items.flatMap((item, i) =>
            permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
              item,
              ...rest,
            ]),
          );
    const fold = (statuses: ReadonlyArray<string>) =>
      statuses.reduce<DeliveryStatus | undefined>(nextStatus, undefined);

    for (const [statuses, end] of [
      [['sent', 'sent', 'delivered', 'read', 'read'], 'read'],
      [['sent', 'delivered', 'read', 'played'], 'played'],
      [['sent', 'delivered', 'failed'], 'failed'],
      [['sent', 'delivered', 'read', 'deleted'], 'deleted'],
    ] as const) {
      for (const order of permutations(statuses)) expect(fold(order)).toBe(end);
    }
  });
});

describe('isTerminalStatus', () => {
  it('is true only for failed and deleted', () => {
    expect(DELIVERY_STATUSES.filter(isTerminalStatus)).toEqual(['failed', 'deleted']);
    expect(isTerminalStatus('bogus')).toBe(false);
  });
});
