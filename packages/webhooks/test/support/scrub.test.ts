import { WebhookPayloadSchema } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { findSecrets } from './fixtures.js';
import { isPlaceholder, PLACEHOLDERS, scrub } from './scrub.js';

// Synthetic values only. The token is assembled at runtime so no token-shaped
// literal sits in the source.
const TOKEN = `EAA${'Synthetic0token1Value2'.repeat(3)}`;
const WABA = '987650000000001';
const PHONE_NUMBER_ID = '123450000000001';
const DISPLAY = '15559876543';
const USER = '447700900123';
const CARD_PHONE = '+44 7700 900456';
const CARD_WA_ID = '447700900456';
const PARTICIPANT = '447700900789';
const NAME = 'Alice Example';
const WAMID_IN = 'wamid.HBgMNDQ3NzAwOTAwMTIzFQIAEhgUM0EwQUJDREVGMDEyMzQ1Njc4OUEA';
const WAMID_OUT = 'wamid.HBgMNDQ3NzAwOTAwMTIzFQIAERgSQTFCMkMzRDRFNUY2QTdCOEM5AA==';
const WAMID_EDITED = 'wamid.HBgMNDQ3NzAwOTAwMTIzFQIAEhgUM0VESVRFRDAxMjM0NTY3ODlBQkMA';
const MEDIA_ID = '1234567890123456';
const MEDIA_URL = `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${MEDIA_ID}&ext=1`;
const CLICK_ID = 'ARAkLkA8rmlFeiCktEJQ-QTwRiyYHAFDLMNDBH0CD3qpjd0HR4irJ6LEkR7Jw';
const TEMPLATE_ID = 987654321012345;
const FLOW_TOKEN = 'flow-token-7f3a9c';

const PRIVATE_VALUES = [
  TOKEN,
  WABA,
  PHONE_NUMBER_ID,
  DISPLAY,
  USER,
  CARD_PHONE,
  CARD_WA_ID,
  PARTICIPANT,
  NAME,
  'Sample Contact',
  WAMID_IN,
  WAMID_OUT,
  WAMID_EDITED,
  MEDIA_ID,
  'lookaside.fbsbx.com',
  'Is my order on its way?',
  'holiday photo',
  'passport.pdf',
  '51.5014',
  '-0.1419',
  'Home Sweet Home',
  '10 Example Street',
  'contact@example.com',
  'Example Ltd',
  'https://example.com/me',
  '1990-02-03',
  'https://fb.me/abcdef',
  'https://ad.example/creative.jpg',
  'Ad headline text',
  'Ad body text',
  CLICK_ID,
  '120000000000077',
  'order-778899',
  FLOW_TOKEN,
  'Very private answer',
  'aWRlbnRpdHkta2V5LWhhc2g=',
  '8f842dbba350821654c9dfed31f5635c',
  String(TEMPLATE_ID),
  'group-48c1a2',
  'Yes please',
  'option-blue',
];

function recorded() {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: WABA,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: DISPLAY, phone_number_id: PHONE_NUMBER_ID },
              contacts: [
                {
                  profile: { name: NAME },
                  wa_id: USER,
                  identity_key_hash: 'aWRlbnRpdHkta2V5LWhhc2g=',
                },
              ],
              messages: [
                {
                  from: USER,
                  id: WAMID_IN,
                  timestamp: '1790000000',
                  type: 'text',
                  text: { body: 'Is my order on its way?' },
                  context: { from: DISPLAY, id: WAMID_OUT },
                  group_id: 'group-48c1a2',
                  referral: {
                    source_url: 'https://fb.me/abcdef',
                    source_id: '120000000000077',
                    source_type: 'ad',
                    body: 'Ad body text',
                    headline: 'Ad headline text',
                    media_type: 'image',
                    image_url: 'https://ad.example/creative.jpg',
                    ctwa_clid: CLICK_ID,
                  },
                },
                {
                  from: USER,
                  id: 'wamid.image1',
                  timestamp: '1790000001',
                  type: 'image',
                  image: {
                    caption: 'holiday photo',
                    mime_type: 'image/jpeg',
                    sha256: 'c2hhMjU2LW9mLXRoZS1maWxl',
                    id: MEDIA_ID,
                    url: MEDIA_URL,
                  },
                },
                {
                  from: USER,
                  id: 'wamid.document1',
                  timestamp: '1790000002',
                  type: 'document',
                  document: {
                    filename: 'passport.pdf',
                    mime_type: 'application/pdf',
                    id: '2234567890123456',
                  },
                },
                {
                  from: USER,
                  id: 'wamid.reaction1',
                  timestamp: '1790000003',
                  type: 'reaction',
                  reaction: { message_id: WAMID_OUT, emoji: '👍' },
                },
                {
                  from: USER,
                  id: 'wamid.location1',
                  timestamp: '1790000004',
                  type: 'location',
                  location: {
                    latitude: 51.5014,
                    longitude: -0.1419,
                    name: 'Home Sweet Home',
                    address: '10 Example Street',
                  },
                },
                {
                  from: USER,
                  id: 'wamid.contacts1',
                  timestamp: '1790000005',
                  type: 'contacts',
                  contacts: [
                    {
                      name: { formatted_name: 'Sample Contact', first_name: 'Sample' },
                      phones: [{ phone: CARD_PHONE, wa_id: CARD_WA_ID, type: 'MOBILE' }],
                      emails: [{ email: 'contact@example.com', type: 'WORK' }],
                      addresses: [{ street: '10 Example Street', type: 'HOME' }],
                      org: { company: 'Example Ltd' },
                      urls: [{ url: 'https://example.com/me', type: 'WORK' }],
                      birthday: '1990-02-03',
                    },
                  ],
                },
                {
                  from: USER,
                  id: 'wamid.button1',
                  timestamp: '1790000006',
                  type: 'button',
                  button: { text: 'Yes please', payload: 'option-blue' },
                },
                {
                  from: USER,
                  id: 'wamid.flow1',
                  timestamp: '1790000007',
                  type: 'interactive',
                  interactive: {
                    type: 'nfm_reply',
                    nfm_reply: {
                      name: 'flow',
                      body: 'Sent',
                      response_json: JSON.stringify({
                        flow_token: FLOW_TOKEN,
                        answer: 'Very private answer',
                        age: 42,
                      }),
                    },
                  },
                },
                {
                  from: USER,
                  id: 'wamid.edit1',
                  timestamp: '1790000008',
                  type: 'edit',
                  edit: {
                    original_message_id: WAMID_EDITED,
                    message: { type: 'text', text: { body: 'holiday photo' } },
                  },
                },
                {
                  from: USER,
                  id: 'wamid.revoke1',
                  timestamp: '1790000009',
                  type: 'revoke',
                  revoke: { original_message_id: WAMID_EDITED },
                },
              ],
              statuses: [
                {
                  id: WAMID_OUT,
                  status: 'failed',
                  timestamp: '1790000010',
                  recipient_id: USER,
                  recipient_participant_id: PARTICIPANT,
                  biz_opaque_callback_data: 'order-778899',
                  conversation: {
                    id: '8f842dbba350821654c9dfed31f5635c',
                    origin: { type: 'service' },
                  },
                  pricing: {
                    billable: true,
                    pricing_model: 'PMP',
                    type: 'regular',
                    category: 'utility',
                  },
                  errors: [
                    {
                      code: 131026,
                      title: 'Message undeliverable',
                      message: 'Message undeliverable',
                      error_data: { details: `Message to +${USER} failed (token ${TOKEN})` },
                    },
                  ],
                },
              ],
            },
          },
          {
            field: 'message_template_status_update',
            value: {
              event: 'APPROVED',
              message_template_id: TEMPLATE_ID,
              message_template_name: 'order_update',
              reason: 'NONE',
            },
          },
          {
            field: 'user_preferences',
            value: {
              metadata: { display_phone_number: DISPLAY, phone_number_id: PHONE_NUMBER_ID },
              user_preferences: [
                {
                  wa_id: USER,
                  category: 'marketing_messages',
                  value: 'stop',
                  timestamp: 1790000011,
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

const VALUE = ['entry', 0, 'changes', 0, 'value'] as const;
const MESSAGES = [...VALUE, 'messages'] as const;

/** The value at a path of keys and indexes, or `undefined`. */
function at(value: unknown, ...path: ReadonlyArray<string | number>): unknown {
  return path.reduce<unknown>(
    (node, key) =>
      typeof node === 'object' && node !== null
        ? (node as Readonly<Record<string | number, unknown>>)[key]
        : undefined,
    value,
  );
}

/** The keys and value types of a value, with strings and numbers reduced to their type. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
  }
  return typeof value;
}

describe('scrub', () => {
  it('removes every private value', () => {
    const text = JSON.stringify(scrub(recorded(), { accessToken: TOKEN }));
    for (const value of PRIVATE_VALUES) expect(text).not.toContain(value);
  });

  it('removes the private values inside flow answers, keeping them JSON', () => {
    const json = at(scrub(recorded()), ...MESSAGES, 7, 'interactive', 'nfm_reply', 'response_json');
    const answers = JSON.parse(String(json));
    expect(Object.keys(answers)).toEqual(['flow_token', 'answer', 'age']);
    expect(answers.age).toBe(0);
    expect(json).not.toContain(FLOW_TOKEN);
  });

  it('gives the same output for the same input, without changing the input', () => {
    const input = recorded();
    expect(scrub(input)).toEqual(scrub(recorded()));
    expect(input).toEqual(recorded());
  });

  it('maps a wamid to one placeholder wherever it appears', () => {
    const out = scrub(recorded());
    const quoted = at(out, ...MESSAGES, 0, 'context', 'id');
    expect(quoted).toMatch(/^wamid\.scrubbed\d+$/);
    expect(at(out, ...VALUE, 'statuses', 0, 'id')).toBe(quoted);
    expect(at(out, ...MESSAGES, 3, 'reaction', 'message_id')).toBe(quoted);
    expect(at(out, ...MESSAGES, 9, 'revoke', 'original_message_id')).toBe(
      at(out, ...MESSAGES, 8, 'edit', 'original_message_id'),
    );
  });

  it('maps ids and numbers to the fake Graph API and simulator defaults', () => {
    const out = scrub(recorded());
    expect(at(out, 'entry', 0, 'id')).toBe(PLACEHOLDERS.businessAccountId);
    expect(at(out, ...VALUE, 'metadata')).toEqual({
      display_phone_number: PLACEHOLDERS.displayPhoneNumber,
      phone_number_id: PLACEHOLDERS.phoneNumberId,
    });
    expect(at(out, ...VALUE, 'contacts', 0)).toMatchObject({
      wa_id: '15550001111',
      profile: { name: 'Test User' },
    });
    expect(at(out, ...MESSAGES, 0, 'from')).toBe('15550001111');
    expect(at(out, ...MESSAGES, 0, 'context', 'from')).toBe(PLACEHOLDERS.displayPhoneNumber);
    expect(at(out, ...MESSAGES, 1, 'image', 'id')).toBe('300000000000001');
    expect(at(out, 'entry', 0, 'changes', 1, 'value', 'message_template_id')).toBe(400000000000001);
  });

  it('replaces identifiers inside other strings', () => {
    const out = scrub(recorded(), { accessToken: TOKEN });
    expect(at(out, ...VALUE, 'statuses', 0, 'errors', 0, 'error_data', 'details')).toBe(
      `Message to +15550001111 failed (token ${PLACEHOLDERS.accessToken})`,
    );
  });

  it('keeps keys, value types and Meta’s enumerated values', () => {
    const input = recorded();
    const out = scrub(input);
    expect(shape(out)).toEqual(shape(input));
    expect(out.entry[0]?.changes.map((change) => change.field)).toEqual([
      'messages',
      'message_template_status_update',
      'user_preferences',
    ]);
    const messages = at(out, ...VALUE, 'messages') as ReadonlyArray<{ type: string }>;
    expect(messages.map((message) => message.type)).toEqual([
      'text',
      'image',
      'document',
      'reaction',
      'location',
      'contacts',
      'button',
      'interactive',
      'edit',
      'revoke',
    ]);
    expect(at(out, ...VALUE, 'statuses', 0)).toMatchObject({
      status: 'failed',
      pricing: { billable: true, pricing_model: 'PMP', type: 'regular', category: 'utility' },
      errors: [{ code: 131026, title: 'Message undeliverable' }],
    });
    expect(at(out, 'entry', 0, 'changes', 1, 'value')).toMatchObject({
      event: 'APPROVED',
      reason: 'NONE',
    });
    expect(at(out, 'entry', 0, 'changes', 2, 'value')).toMatchObject({
      user_preferences: [{ category: 'marketing_messages', value: 'stop' }],
    });
  });

  it('still parses with WebhookPayloadSchema', () => {
    const out = scrub(recorded());
    expect(WebhookPayloadSchema.parse(out)).toEqual(out);
  });

  it('removes business-scoped user ids and usernames, mapping one user id to one placeholder', () => {
    const userId = 'GB.7731904456120938';
    const parentId = 'GB.ENT.5512098873410';
    const value = {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: DISPLAY, phone_number_id: PHONE_NUMBER_ID },
      contacts: [
        {
          profile: { name: NAME, username: 'alice.example' },
          user_id: userId,
          parent_user_id: parentId,
        },
      ],
      messages: [
        {
          from_user_id: userId,
          from_parent_user_id: parentId,
          id: WAMID_IN,
          timestamp: '1790000000',
          type: 'text',
          text: { body: 'Is my order on its way?' },
        },
      ],
      statuses: [
        {
          id: WAMID_OUT,
          status: 'delivered',
          timestamp: '1790000001',
          recipient_user_id: userId,
          recipient_parent_user_id: parentId,
        },
      ],
    };
    const payload = {
      object: 'whatsapp_business_account',
      entry: [{ id: WABA, changes: [{ field: 'messages', value }] }],
    };
    const out = scrub(payload);
    const text = JSON.stringify(out);
    for (const secret of [userId, parentId, 'alice.example', NAME]) {
      expect(text).not.toContain(secret);
    }
    const scrubbed = out.entry[0]?.changes[0]?.value;
    expect(scrubbed?.messages[0]?.from_user_id).toBe(scrubbed?.contacts[0]?.user_id);
    expect(scrubbed?.statuses[0]?.recipient_user_id).toBe(scrubbed?.contacts[0]?.user_id);
    expect(WebhookPayloadSchema.parse(out)).toEqual(out);
  });

  it('removes the previous and new user ids of an identity change, keeping one placeholder per id', () => {
    const before = 'GB.7731904456120938';
    const after = 'GB.9902118835640021';
    const parentBefore = 'GB.ENT.5512098873410';
    const parentAfter = 'GB.ENT.6620019938452';
    const message = {
      from_user_id: before,
      from_parent_user_id: parentBefore,
      id: WAMID_IN,
      timestamp: '1790000000',
      type: 'system',
      system: {
        body: `User changed from ${before} to ${after}`,
        user_id: after,
        previous_user_id: before,
        parent_user_id: parentAfter,
        previous_parent_user_id: parentBefore,
        type: 'user_changed_user_id',
      },
    };
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: WABA,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: DISPLAY, phone_number_id: PHONE_NUMBER_ID },
                messages: [message],
              },
            },
          ],
        },
      ],
    };
    const out = scrub(payload);
    const text = JSON.stringify(out);
    for (const secret of [before, after, parentBefore, parentAfter]) {
      expect(text).not.toContain(secret);
    }
    const scrubbed = out.entry[0]?.changes[0]?.value.messages[0];
    expect(scrubbed?.system.previous_user_id).toBe(scrubbed?.from_user_id);
    expect(scrubbed?.system.previous_parent_user_id).toBe(scrubbed?.from_parent_user_id);
    expect(scrubbed?.system.user_id).toMatch(/^scrubbed-\d+$/);
    expect(scrubbed?.system.user_id).not.toBe(scrubbed?.system.previous_user_id);
    expect(scrubbed?.system.type).toBe('user_changed_user_id');
    expect(WebhookPayloadSchema.parse(out)).toEqual(out);
  });

  it('removes the business’s own username, keeping its status and context', () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: WABA,
          time: 1790000000,
          changes: [
            {
              field: 'business_username_updates',
              value: {
                display_phone_number: DISPLAY,
                username: 'alicesflowers',
                status: 'approved',
                context: 'revoked',
              },
            },
          ],
        },
      ],
    };
    const out = scrub(payload);
    expect(JSON.stringify(out)).not.toContain('alicesflowers');
    expect(out.entry[0]?.changes[0]?.value).toEqual({
      display_phone_number: PLACEHOLDERS.displayPhoneNumber,
      username: PLACEHOLDERS.token(1),
      status: 'approved',
      context: 'revoked',
    });
    expect(WebhookPayloadSchema.parse(out)).toEqual(out);
  });

  it('replaces the given secrets wherever they appear', () => {
    const out = scrub(
      { note: `phone ${PHONE_NUMBER_ID} on account ${WABA}, recipient +447700900999` },
      { phoneNumberId: PHONE_NUMBER_ID, businessAccountId: WABA, phoneNumbers: ['+447700900999'] },
    );
    expect(out.note).toBe(
      `phone ${PLACEHOLDERS.phoneNumberId} on account ${PLACEHOLDERS.businessAccountId}, recipient +15550001111`,
    );
  });

  it('replaces a token-shaped string even when the token was not given', () => {
    expect(scrub({ note: `bearer ${TOKEN}` }).note).toBe(`bearer ${PLACEHOLDERS.accessToken}`);
  });

  it('does not replace an identifier inside a longer number', () => {
    const out = scrub({ entry: [{ id: '178999', changes: [] }], note: '1789990000 and 178999' });
    expect(out.note).toBe(`1789990000 and ${PLACEHOLDERS.businessAccountId}`);
  });
});

/** What Meta sends with a shared contact: its name and number again, as base64 vCard text. */
function cardOf(name: string, phone: string, waId: string): string {
  const text = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `N:${name.split(' ').reverse().join(';')};;;`,
    `FN:${name}`,
    `TEL;type=CELL;waid=${waId}:${phone}`,
    'END:VCARD',
  ].join('\n');
  return Buffer.from(text, 'utf8').toString('base64');
}

const decode = (value: unknown): string => Buffer.from(String(value), 'base64').toString('utf8');

/** A webhook with one shared-contacts message. */
function sharedContacts(contacts: ReadonlyArray<unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: WABA,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: DISPLAY, phone_number_id: PHONE_NUMBER_ID },
              messages: [
                {
                  from: USER,
                  id: 'wamid.contacts2',
                  timestamp: '1790000005',
                  type: 'contacts',
                  contacts,
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

describe('scrub: contact vCards', () => {
  const CONTACT = {
    name: { formatted_name: 'Sample Contact', first_name: 'Sample', last_name: 'Contact' },
    phones: [{ phone: CARD_PHONE, wa_id: CARD_WA_ID, type: 'CELL' }],
    vcard: cardOf('Sample Contact', CARD_PHONE, CARD_WA_ID),
    origin: 'contact_share',
  };
  const ORIGINAL_PARTS = ['Sample', 'Contact', '7700', CARD_WA_ID];
  const CONTACTS = [...MESSAGES, 0, 'contacts'] as const;

  it('replaces the whole vCard with one that holds only the contact’s placeholders', () => {
    const out = scrub(sharedContacts([CONTACT]));
    const vcard = at(out, ...CONTACTS, 0, 'vcard');
    // The sender's number is the first one seen, so the contact's number is the second.
    expect(decode(vcard)).toBe(
      [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `N:;${PLACEHOLDERS.name(1)};;;`,
        `FN:${PLACEHOLDERS.name(1)}`,
        `TEL;type=CELL:+${PLACEHOLDERS.phoneNumber(2)}`,
        'END:VCARD',
      ].join('\n'),
    );
    expect(at(out, ...CONTACTS, 0, 'phones', 0, 'phone')).toBe(`+${PLACEHOLDERS.phoneNumber(2)}`);
    expect(at(out, ...CONTACTS, 0, 'name', 'formatted_name')).toBe(PLACEHOLDERS.name(1));
  });

  it('keeps nothing of the original, encoded or decoded', () => {
    const out = scrub(sharedContacts([CONTACT]));
    const text = JSON.stringify(out);
    expect(text).not.toContain(CONTACT.vcard);
    expect(text).not.toContain(CONTACT.vcard.replace(/=+$/, ''));
    const decoded = decode(at(out, ...CONTACTS, 0, 'vcard'));
    for (const part of [...ORIGINAL_PARTS, CARD_PHONE]) {
      expect(text).not.toContain(part);
      expect(decoded).not.toContain(part);
    }
  });

  it('keeps the contact’s keys, their order, and Meta’s own origin value', () => {
    const out = scrub(sharedContacts([CONTACT]));
    const contact = at(out, ...CONTACTS, 0) as Record<string, unknown>;
    expect(Object.keys(contact)).toEqual(Object.keys(CONTACT));
    expect(contact.origin).toBe('contact_share');
    expect(WebhookPayloadSchema.parse(out)).toEqual(out);
  });

  it('gives the same vCard whatever order the contact’s keys come in', () => {
    const { vcard, ...rest } = CONTACT;
    const first = scrub(sharedContacts([{ vcard, ...rest }]));
    const last = scrub(sharedContacts([{ ...rest, vcard }]));
    expect(at(first, ...CONTACTS, 0, 'vcard')).toBe(at(last, ...CONTACTS, 0, 'vcard'));
    expect(at(first, ...CONTACTS, 0, 'vcard')).toBe(
      at(scrub(sharedContacts([CONTACT])), ...CONTACTS, 0, 'vcard'),
    );
  });

  it('gives each contact its own placeholders, and the same ones on every run', () => {
    const second = {
      ...CONTACT,
      name: { formatted_name: 'Second Contact' },
      phones: [{ phone: '+44 7700 900999', wa_id: '447700900999' }],
      vcard: cardOf('Second Contact', '+44 7700 900999', '447700900999'),
    };
    const out = scrub(sharedContacts([CONTACT, second]));
    const [a, b] = [0, 1].map((i) => decode(at(out, ...CONTACTS, i, 'vcard')));
    expect(a).toContain(`FN:${PLACEHOLDERS.name(1)}\n`);
    expect(b).toBe(
      [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `N:;${PLACEHOLDERS.name(4)};;;`,
        `FN:${PLACEHOLDERS.name(4)}`,
        `TEL;type=CELL:+${PLACEHOLDERS.phoneNumber(3)}`,
        'END:VCARD',
      ].join('\n'),
    );
    expect(scrub(sharedContacts([CONTACT, second]))).toEqual(out);
  });

  it('lists a number for every phone the contact has, and none when it has none', () => {
    const many = {
      ...CONTACT,
      phones: [
        { phone: CARD_PHONE, wa_id: CARD_WA_ID },
        { wa_id: '447700900999' },
        { type: 'HOME' },
      ],
    };
    const none = { name: { first_name: 'Sample' }, vcard: CONTACT.vcard };
    const out = scrub(sharedContacts([many, none]));
    expect(
      decode(at(out, ...CONTACTS, 0, 'vcard'))
        .split('\n')
        .filter((l) => l.startsWith('TEL')),
    ).toEqual([
      `TEL;type=CELL:+${PLACEHOLDERS.phoneNumber(2)}`,
      `TEL;type=CELL:${PLACEHOLDERS.phoneNumber(3)}`,
    ]);
    const bare = decode(at(out, ...CONTACTS, 1, 'vcard'));
    expect(bare).not.toContain('TEL');
    expect(bare).toContain(`FN:${PLACEHOLDERS.name(2)}\n`);
  });

  it('writes the first placeholder name for a contact without a name, and for a vCard outside a contact', () => {
    const lone = decode(scrub({ vcard: CONTACT.vcard }).vcard);
    expect(lone).toBe(
      [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `N:;${PLACEHOLDERS.name(1)};;;`,
        `FN:${PLACEHOLDERS.name(1)}`,
        'END:VCARD',
      ].join('\n'),
    );
    const nameless = scrub(sharedContacts([{ vcard: CONTACT.vcard }]));
    expect(decode(at(nameless, ...CONTACTS, 0, 'vcard'))).toBe(lone);
    expect(scrub({ vcards: [{ vcard: [CONTACT.vcard] }] })).toEqual({
      vcards: [{ vcard: [PLACEHOLDERS.vcard(PLACEHOLDERS.name(1), [])] }],
    });
  });

  it('leaves a vCard that is not a string as it is', () => {
    expect(scrub({ vcard: null, other: { vcard: 5 } })).toEqual({
      vcard: null,
      other: { vcard: 5 },
    });
  });

  it('writes a vCard the leak check accepts', () => {
    const cleaned = JSON.stringify(scrub(sharedContacts([CONTACT])));
    expect(findSecrets(cleaned, { MYNA_LIVE_TO: USER })).toEqual([]);
  });
});

describe('isPlaceholder', () => {
  it('recognises the placeholders the scrubber writes', () => {
    for (const value of [
      PLACEHOLDERS.businessAccountId,
      PLACEHOLDERS.phoneNumberId,
      PLACEHOLDERS.displayPhoneNumber,
      PLACEHOLDERS.phoneNumber(1),
      PLACEHOLDERS.phoneNumber(42),
      PLACEHOLDERS.mediaId(3),
      String(PLACEHOLDERS.templateId(2)),
      PLACEHOLDERS.otherId(7),
    ]) {
      expect(isPlaceholder(value)).toBe(true);
    }
  });

  it('rejects real-looking numbers and ids', () => {
    for (const value of [USER, DISPLAY, WABA, MEDIA_ID, '16505551234']) {
      expect(isPlaceholder(value)).toBe(false);
    }
  });
});
