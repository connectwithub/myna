import { LIMITS } from '@mynakit/cloud-api';
import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

const TO = '15550001111';
const LINK = 'https://example.com/media.png';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness !== undefined) expectNoSecrets(harness.logs.lines);
  await harness?.close();
  harness = undefined;
});

const live = () => startHarness({ live: true, fake: { accessToken: TOKEN_CANARY } });

/** Input the tool’s own schema refuses: the SDK answers, and no request is made. */
const SCHEMA_REFUSED: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
  ['send_text', 'no body', { to: TO }],
  ['send_text', 'an empty recipient', { to: '', body: 'Hi' }],
  ['send_text', 'a body over the cap', { to: TO, body: 'x'.repeat(LIMITS.textBody + 1) }],
  ['send_template', 'no name', { to: TO, language: 'en_US' }],
  ['send_template', 'no language', { to: TO, name: 'hello_world' }],
  [
    'send_template',
    'components together with a body',
    { to: TO, name: 't', language: 'en_US', body: ['a'], components: [] },
  ],
  [
    'send_template',
    'an image header with neither id nor link',
    { to: TO, name: 't', language: 'en_US', header: { type: 'image' } },
  ],
  [
    'send_template',
    'a header of an unknown type',
    { to: TO, name: 't', language: 'en_US', header: { type: 'sound', text: 'x' } },
  ],
  [
    'send_template',
    'a button of an unknown type',
    { to: TO, name: 't', language: 'en_US', buttons: [{ type: 'call', index: 0 }] },
  ],
  [
    'send_template',
    'a negative button index',
    {
      to: TO,
      name: 't',
      language: 'en_US',
      buttons: [{ type: 'quick_reply', index: -1, payload: 'p' }],
    },
  ],
  ['send_image', 'neither id nor link', { to: TO }],
  ['send_image', 'both id and link', { to: TO, mediaId: '1', link: LINK }],
  [
    'send_image',
    'a caption over the cap',
    { to: TO, link: LINK, caption: 'x'.repeat(LIMITS.caption + 1) },
  ],
  ['send_video', 'neither id nor link', { to: TO }],
  ['send_video', 'both id and link', { to: TO, mediaId: '1', link: LINK }],
  ['send_document', 'neither id nor link', { to: TO, filename: 'a.pdf' }],
  ['send_document', 'an empty file name', { to: TO, link: LINK, filename: '' }],
  ['send_audio', 'neither id nor link', { to: TO, voice: true }],
  ['send_audio', 'a voice flag that is not a boolean', { to: TO, link: LINK, voice: 'yes' }],
  ['send_sticker', 'neither id nor link', { to: TO }],
  [
    'send_reply_buttons',
    'four buttons',
    {
      to: TO,
      body: 'Pick',
      buttons: ['a', 'b', 'c', 'd'].map((id) => ({ id, title: id })),
    },
  ],
  ['send_reply_buttons', 'no buttons', { to: TO, body: 'Pick', buttons: [] }],
  [
    'send_reply_buttons',
    'a title over the cap',
    {
      to: TO,
      body: 'Pick',
      buttons: [{ id: 'a', title: 'x'.repeat(LIMITS.replyButtonTitle + 1) }],
    },
  ],
  [
    'send_reply_buttons',
    'a media header with both id and link',
    {
      to: TO,
      body: 'Pick',
      buttons: [{ id: 'a', title: 'A' }],
      header: { type: 'image', mediaId: '1', link: LINK },
    },
  ],
  ['send_list', 'no sections', { to: TO, body: 'Pick', buttonText: 'Open', sections: [] }],
  [
    'send_list',
    'a section without rows',
    { to: TO, body: 'Pick', buttonText: 'Open', sections: [{ rows: [] }] },
  ],
  [
    'send_list',
    'more rows than the cap',
    {
      to: TO,
      body: 'Pick',
      buttonText: 'Open',
      sections: [
        {
          rows: Array.from({ length: LIMITS.listRows + 1 }, (_, i) => ({
            id: `r${i}`,
            title: `Row ${i}`,
          })),
        },
      ],
    },
  ],
  [
    'send_list',
    'a button text over the cap',
    {
      to: TO,
      body: 'Pick',
      buttonText: 'x'.repeat(LIMITS.listButtonText + 1),
      sections: [{ rows: [{ id: 'a', title: 'A' }] }],
    },
  ],
  ['send_cta_url', 'no url', { to: TO, body: 'Visit', displayText: 'Open' }],
  [
    'send_cta_url',
    'a label over the cap',
    { to: TO, body: 'Visit', displayText: 'x'.repeat(LIMITS.ctaUrlDisplayText + 1), url: LINK },
  ],
  ['send_reaction', 'no message id', { to: TO, emoji: '👍' }],
  ['send_reaction', 'no emoji', { to: TO, messageId: 'wamid.R' }],
  [
    'send_reaction',
    'a replyTo, which a reaction cannot take',
    { to: TO, messageId: 'w', emoji: '👍', replyTo: 'wamid.Q' },
  ],
  ['send_location', 'a latitude past the pole', { to: TO, latitude: 91, longitude: 0 }],
  ['send_location', 'a longitude past the date line', { to: TO, latitude: 0, longitude: 181 }],
  ['send_location', 'no longitude', { to: TO, latitude: 0 }],
  ['send_contacts', 'no cards', { to: TO, contacts: [] }],
  ['send_contacts', 'a card without a formatted name', { to: TO, contacts: [{ name: {} }] }],
  ['mark_read', 'no message id', {}],
  ['mark_read', 'an empty message id', { messageId: '' }],
];

describe('input the schema refuses', () => {
  it.each(SCHEMA_REFUSED)(
    '%s with %s gives an error result and makes no request',
    async (tool, _why, args) => {
      harness = await live();
      const outcome = await harness.call(tool, args);
      expect(outcome.isError, outcome.summary).toBe(true);
      expect(harness.graph.requests).toEqual([]);
      expect(harness.graph.accepted).toEqual([]);
      expectNoSecrets(outcome.result);
    },
  );

  it('names the rule when a media tool gets both or neither of mediaId and link', async () => {
    harness = await live();
    for (const args of [{ to: TO }, { to: TO, mediaId: '1', link: LINK }]) {
      const outcome = await harness.call('send_image', args);
      expect(outcome.isError).toBe(true);
      expect(outcome.summary).toContain('exactly one of mediaId and link');
    }
    expect(harness.graph.requests).toEqual([]);
  });
});

describe('input only cloud-api refuses', () => {
  it.each([
    ['send_image', 'a link that is not https', { to: TO, link: 'http://example.com/a.png' }],
    [
      'send_reply_buttons',
      'two buttons with the same id',
      {
        to: TO,
        body: 'Pick',
        buttons: [
          { id: 'same', title: 'One' },
          { id: 'same', title: 'Two' },
        ],
      },
    ],
    [
      'send_list',
      'two rows with the same id',
      {
        to: TO,
        body: 'Pick',
        buttonText: 'Open',
        sections: [
          {
            rows: [
              { id: 'same', title: 'One' },
              { id: 'same', title: 'Two' },
            ],
          },
        ],
      },
    ],
    ['send_text', 'a recipient that is not a number', { to: 'not-a-number', body: 'Hi' }],
  ] as const)(
    '%s with %s gives a validation error with a path, and no request',
    async (tool, _why, args) => {
      harness = await live();
      const outcome = await harness.call(tool, { ...args });
      expect(outcome.json).toMatchObject({
        error: { kind: 'validation', retryable: false, deliveryUnknown: false },
      });
      const issues = (outcome.json as { error: { issues?: Array<{ path: unknown[] }> } }).error
        .issues;
      expect(issues?.length).toBeGreaterThan(0);
      expect(Array.isArray(issues?.[0]?.path)).toBe(true);
      expect(outcome.summary).toContain('Nothing was sent.');
      expect(harness.graph.requests).toEqual([]);
    },
  );
});

/** A valid input for each tool, to meet a failure on the far side. */
const VALID: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['send_text', { to: TO, body: 'Hi' }],
  ['send_template', { to: TO, name: 'hello_world', language: 'en_US' }],
  ['send_image', { to: TO, link: LINK }],
  ['send_video', { to: TO, link: 'https://example.com/a.mp4' }],
  ['send_document', { to: TO, link: 'https://example.com/a.pdf' }],
  ['send_audio', { to: TO, link: 'https://example.com/a.ogg' }],
  ['send_sticker', { to: TO, link: 'https://example.com/a.webp' }],
  ['send_reply_buttons', { to: TO, body: 'Pick', buttons: [{ id: 'a', title: 'A' }] }],
  [
    'send_list',
    { to: TO, body: 'Pick', buttonText: 'Open', sections: [{ rows: [{ id: 'a', title: 'A' }] }] },
  ],
  ['send_cta_url', { to: TO, body: 'Visit', displayText: 'Open', url: 'https://example.com' }],
  ['send_reaction', { to: TO, messageId: 'wamid.R', emoji: '👍' }],
  ['send_location', { to: TO, latitude: 1, longitude: 2 }],
  ['send_contacts', { to: TO, contacts: [{ name: { formatted_name: 'Ada' } }] }],
];

describe('Meta’s refusal of a send', () => {
  it.each(VALID)('%s reports a meta error, with nothing sent', async (tool, args) => {
    harness = await live();
    harness.graph.failNext({
      kind: 'meta-error',
      status: 400,
      code: 131030,
      details: 'Recipient phone number not in allowed list',
    });
    const outcome = await harness.call(tool, args);
    expect(outcome.isError).toBe(true);
    expect(outcome.json).toMatchObject({
      error: {
        kind: 'meta',
        code: 131030,
        category: 'recipient',
        retryable: false,
        deliveryUnknown: false,
        details: 'Recipient phone number not in allowed list',
        tool,
        mode: 'live',
      },
    });
    expect(outcome.summary).toContain('Nothing was sent.');
    expect(harness.graph.requests).toHaveLength(1);
    expect(harness.graph.accepted).toEqual([]);
    expectNoSecrets(outcome.result);
  });
});

describe('a send whose outcome cannot be known', () => {
  it('is delivery_unknown after a dropped connection, for a template too', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'drop-connection' });
    const outcome = await harness.call('send_template', {
      to: TO,
      name: 'hello_world',
      language: 'en_US',
    });
    expect(outcome.json).toMatchObject({
      error: {
        kind: 'delivery_unknown',
        deliveryUnknown: true,
        retryable: false,
        tool: 'send_template',
      },
    });
    expect(outcome.summary).toContain('Do not resend automatically');
    expect(harness.graph.requests).toHaveLength(1);
    expectNoSecrets(outcome.result);
  });

  it('is delivery_unknown after a gateway page', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'gateway-error', status: 502 });
    const outcome = await harness.call('send_image', { to: TO, link: LINK });
    expect(outcome.json).toMatchObject({
      error: { kind: 'delivery_unknown', deliveryUnknown: true, retryable: false },
    });
    expect(harness.graph.requests).toHaveLength(1);
  });
});

describe('mark_read on a failing network', () => {
  it('is repeated once, because marking read is safe to repeat', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'drop-connection' });
    const outcome = await harness.call('mark_read', { messageId: 'wamid.R' });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(harness.graph.requests).toHaveLength(2);
    expect(harness.graph.readReceipts).toHaveLength(1);
  });

  it('is a retryable network error, never delivery_unknown, when both attempts fail', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'drop-connection' }, { times: 2 });
    const outcome = await harness.call('mark_read', { messageId: 'wamid.R' });
    expect(outcome.json).toMatchObject({
      error: { kind: 'network', retryable: true, tool: 'mark_read' },
    });
    expect(outcome.json).not.toHaveProperty('error.deliveryUnknown');
  });

  it('reports Meta’s refusal as a meta error', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'meta-error', status: 401, code: 190 });
    const outcome = await harness.call('mark_read', { messageId: 'wamid.R' });
    expect(outcome.json).toMatchObject({
      error: { kind: 'meta', code: 190, category: 'auth', retryable: false },
    });
    expect(outcome.json).not.toHaveProperty('error.deliveryUnknown');
  });
});
