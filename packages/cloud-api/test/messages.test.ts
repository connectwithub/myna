import { describe, expect, it, vi } from 'vitest';
import { CloudApiClient, LIMITS, UnexpectedResponseError, ValidationError } from '../src/index.js';
import { OutboundMessageSchema } from '../src/schemas/messages.js';

const SEND_RESPONSE = {
  messaging_product: 'whatsapp',
  contacts: [{ input: '15551234567', wa_id: '15551234567' }],
  messages: [{ id: 'wamid.ABC' }],
};

function client(responseBody: unknown = SEND_RESPONSE) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(responseBody), { status: 200 }));
  const wa = new CloudApiClient({ accessToken: 't', phoneNumberId: '123', fetch, retry: false });
  const sentBody = () =>
    JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
  return { wa, fetch, sentBody };
}

const TO = '15551234567';
const ENVELOPE = { messaging_product: 'whatsapp', recipient_type: 'individual', to: TO } as const;

describe('messages.sendText', () => {
  it("builds Meta's text payload and returns the message id", async () => {
    const { wa, fetch, sentBody } = client();
    const sent = await wa.messages.sendText({ to: '+15551234567', body: 'Hello' });

    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://graph.facebook.com/v25.0/123/messages',
    );
    expect(sentBody()).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '+15551234567',
      type: 'text',
      text: { body: 'Hello' },
    });
    expect(sent).toMatchObject({ id: 'wamid.ABC', waId: '15551234567', messageStatus: undefined });
  });

  it('adds preview, reply context and callback data when given', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendText({
      to: '15551234567',
      body: 'See https://example.com',
      previewUrl: true,
      replyTo: 'wamid.PREV',
      callbackData: 'order-42',
    });
    expect(sentBody()).toMatchObject({
      text: { body: 'See https://example.com', preview_url: true },
      context: { message_id: 'wamid.PREV' },
      biz_opaque_callback_data: 'order-42',
    });
  });

  it.each([
    ['an empty body', { to: '15551234567', body: '' }],
    ['a body over 4096 characters', { to: '15551234567', body: 'x'.repeat(4097) }],
    ['a recipient with letters', { to: 'not-a-number', body: 'hi' }],
    ['a recipient that is too short', { to: '123', body: 'hi' }],
  ])('rejects %s without calling Meta', async (_label, input) => {
    const { wa, fetch } = client();
    await expect(wa.messages.sendText(input)).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports where validation failed', async () => {
    const { wa } = client();
    const error = await wa.messages.sendText({ to: '15551234567', body: '' }).catch((e) => e);
    expect(error.issues[0].path).toEqual(['text', 'body']);
  });
});

describe('messages.send', () => {
  it('passes unknown fields through to Meta', async () => {
    const { wa, sentBody } = client();
    await wa.messages.send({
      messaging_product: 'whatsapp',
      to: '15551234567',
      type: 'text',
      text: { body: 'hi' },
      future_field: 1,
    } as never);
    expect(sentBody().future_field).toBe(1);
  });

  it('accepts an interactive flow message in the documented shape', async () => {
    const { wa, sentBody } = client();
    const flow = {
      ...ENVELOPE,
      type: 'interactive',
      interactive: {
        type: 'flow',
        header: { type: 'text', text: 'Book a visit' },
        body: { text: 'Pick a time that suits you.' },
        footer: { text: 'Takes a minute' },
        action: {
          name: 'flow',
          parameters: {
            flow_message_version: '3',
            flow_token: 'opaque-token-1',
            flow_id: '1234567890',
            flow_cta: 'Book',
            flow_action: 'navigate',
            flow_action_payload: { screen: 'WELCOME', data: { visit_type: 'first' } },
          },
        },
      },
    } as const;
    await wa.messages.send(flow);
    expect(sentBody()).toEqual(flow);
  });

  it('rejects a flow named by both id and name', async () => {
    const { wa, fetch } = client();
    const error = await wa.messages
      .send({
        ...ENVELOPE,
        type: 'interactive',
        interactive: {
          type: 'flow',
          body: { text: 'Hi' },
          action: {
            name: 'flow',
            parameters: {
              flow_message_version: '3',
              flow_id: '1',
              flow_name: 'booking',
              flow_cta: 'Book',
            },
          },
        },
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues[0].path).toEqual(['interactive', 'action', 'parameters']);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('messages.sendTemplate', () => {
  it('sends name and language alone when the template has no variables', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendTemplate({ to: TO, name: 'hello_world', language: 'en_US' });
    expect(sentBody()).toEqual({
      ...ENVELOPE,
      type: 'template',
      template: { name: 'hello_world', language: { code: 'en_US' } },
    });
  });

  it('sends positional body values as text parameters in order', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendTemplate({
      to: TO,
      name: 'order_confirmation',
      language: 'en_US',
      body: ['Jessica', 'SKBUP2-4CPIG9'],
    });
    expect(sentBody().template.components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Jessica' },
          { type: 'text', text: 'SKBUP2-4CPIG9' },
        ],
      },
    ]);
  });

  it('sends named body values with parameter_name on each parameter', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendTemplate({
      to: TO,
      name: 'order_confirmation',
      language: 'en_US',
      body: { first_name: 'Jessica', order_number: 'SKBUP2-4CPIG9' },
    });
    expect(sentBody().template.components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', parameter_name: 'first_name', text: 'Jessica' },
          { type: 'text', parameter_name: 'order_number', text: 'SKBUP2-4CPIG9' },
        ],
      },
    ]);
  });

  it('does not compile with positional and named body values mixed', () => {
    // Never called: the type checker verifies the directives below.
    const compileOnly = (wa: CloudApiClient) => [
      wa.messages.sendTemplate({
        to: TO,
        name: 'order_confirmation',
        language: 'en_US',
        // @ts-expect-error a body is a list of values or an object of named values, not both
        body: ['Jessica', { order_number: 'SKBUP2-4CPIG9' }],
      }),
      // @ts-expect-error raw components replace header, body and buttons, so not both
      wa.messages.sendTemplate({
        to: TO,
        name: 'order_confirmation',
        language: 'en_US',
        body: ['Jessica'],
        components: [],
      }),
    ];
    expect(compileOnly).toBeTypeOf('function');
  });

  it.each([
    ['text', { type: 'text', text: 'Spring sale' }, { type: 'text', text: 'Spring sale' }],
    [
      'image by id',
      { type: 'image', id: '300000000000001' },
      { type: 'image', image: { id: '300000000000001' } },
    ],
    [
      'image by link',
      { type: 'image', link: 'https://example.com/a.png' },
      { type: 'image', image: { link: 'https://example.com/a.png' } },
    ],
    [
      'video by id',
      { type: 'video', id: '300000000000002' },
      { type: 'video', video: { id: '300000000000002' } },
    ],
    [
      'video by link',
      { type: 'video', link: 'https://example.com/a.mp4' },
      { type: 'video', video: { link: 'https://example.com/a.mp4' } },
    ],
    [
      'document by id',
      { type: 'document', id: '300000000000003' },
      { type: 'document', document: { id: '300000000000003' } },
    ],
    [
      'document by link with a filename',
      { type: 'document', link: 'https://example.com/a.pdf', filename: 'invoice.pdf' },
      {
        type: 'document',
        document: { link: 'https://example.com/a.pdf', filename: 'invoice.pdf' },
      },
    ],
    [
      'location',
      { type: 'location', latitude: 37.44, longitude: -122.16, name: 'Shop', address: '1 Main St' },
      {
        type: 'location',
        location: { latitude: 37.44, longitude: -122.16, name: 'Shop', address: '1 Main St' },
      },
    ],
  ] as const)('sends a %s header as one header component', async (_label, header, parameter) => {
    const { wa, sentBody } = client();
    await wa.messages.sendTemplate({ to: TO, name: 'promo', language: 'en_US', header });
    const components = sentBody().template.components;
    expect(components).toEqual([{ type: 'header', parameters: [parameter] }]);
  });

  it.each([
    [
      'quick_reply',
      { type: 'quick_reply', index: 0, payload: 'track-order' },
      [{ type: 'payload', payload: 'track-order' }],
    ],
    ['url', { type: 'url', index: 1, text: 'SKBUP2' }, [{ type: 'text', text: 'SKBUP2' }]],
    [
      'copy_code',
      { type: 'copy_code', index: 2, couponCode: 'SPRING25' },
      [{ type: 'coupon_code', coupon_code: 'SPRING25' }],
    ],
    [
      'flow',
      { type: 'flow', index: 3, flowToken: 'opaque-1' },
      [{ type: 'action', action: { flow_token: 'opaque-1' } }],
    ],
    [
      'flow with action data',
      { type: 'flow', index: 3, flowToken: 'opaque-1', flowActionData: { plan: 'basic' } },
      [{ type: 'action', action: { flow_token: 'opaque-1', flow_action_data: { plan: 'basic' } } }],
    ],
  ] as const)(
    'sends a %s button with its index as a string',
    async (_label, button, parameters) => {
      const { wa, sentBody } = client();
      await wa.messages.sendTemplate({
        to: TO,
        name: 'promo',
        language: 'en_US',
        buttons: [button],
      });
      expect(sentBody().template.components).toEqual([
        { type: 'button', sub_type: button.type, index: String(button.index), parameters },
      ]);
    },
  );

  it('emits header, body and buttons in that order', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendTemplate({
      to: TO,
      name: 'promo',
      language: 'en_US',
      buttons: [
        { type: 'quick_reply', index: 1, payload: 'stop' },
        { type: 'url', index: 0, text: 'spring' },
      ],
      body: ['Jessica'],
      header: { type: 'text', text: 'Spring' },
    });
    const components = sentBody().template.components as Array<Record<string, unknown>>;
    expect(components.map((c) => [c.type, c.sub_type, c.index])).toEqual([
      ['header', undefined, undefined],
      ['body', undefined, undefined],
      ['button', 'quick_reply', '1'],
      ['button', 'url', '0'],
    ]);
  });

  it('accepts a button index on the wire as a number or a string of digits', () => {
    const withIndex = (index: unknown) => ({
      ...ENVELOPE,
      type: 'template',
      template: {
        name: 'promo',
        language: { code: 'en_US' },
        components: [
          {
            type: 'button',
            sub_type: 'quick_reply',
            index,
            parameters: [{ type: 'payload', payload: 'stop' }],
          },
        ],
      },
    });
    expect(OutboundMessageSchema.safeParse(withIndex(0)).success).toBe(true);
    expect(OutboundMessageSchema.safeParse(withIndex('0')).success).toBe(true);
    expect(OutboundMessageSchema.safeParse(withIndex(-1)).success).toBe(false);
    expect(OutboundMessageSchema.safeParse(withIndex('first')).success).toBe(false);
  });

  it('sends raw components as given, for parameter types the helper does not build', async () => {
    const { wa, sentBody } = client();
    const components = [
      {
        type: 'body',
        parameters: [
          {
            type: 'currency',
            currency: { fallback_value: '$100.99', code: 'USD', amount_1000: 100990 },
          },
          { type: 'date_time', date_time: { fallback_value: 'February 25, 1977' } },
        ],
      },
    ];
    await wa.messages.sendTemplate({ to: TO, name: 'receipt', language: 'en_US', components });
    expect(sentBody().template.components).toEqual(components);
  });
});

describe('messages media helpers', () => {
  it.each([
    [
      'sendImage',
      (wa: CloudApiClient) => wa.messages.sendImage({ to: TO, id: '1', caption: 'Look' }),
      { type: 'image', image: { id: '1', caption: 'Look' } },
    ],
    [
      'sendVideo',
      (wa: CloudApiClient) => wa.messages.sendVideo({ to: TO, link: 'https://example.com/v.mp4' }),
      { type: 'video', video: { link: 'https://example.com/v.mp4' } },
    ],
    [
      'sendDocument',
      (wa: CloudApiClient) =>
        wa.messages.sendDocument({ to: TO, id: '2', caption: 'Invoice', filename: 'inv.pdf' }),
      { type: 'document', document: { id: '2', caption: 'Invoice', filename: 'inv.pdf' } },
    ],
    [
      'sendAudio',
      (wa: CloudApiClient) => wa.messages.sendAudio({ to: TO, id: '3', voice: true }),
      { type: 'audio', audio: { id: '3', voice: true } },
    ],
    [
      'sendSticker',
      (wa: CloudApiClient) =>
        wa.messages.sendSticker({ to: TO, link: 'https://example.com/s.webp' }),
      { type: 'sticker', sticker: { link: 'https://example.com/s.webp' } },
    ],
  ] as const)('%s builds the media payload', async (_label, send, expected) => {
    const { wa, sentBody } = client();
    await send(wa);
    expect(sentBody()).toEqual({ ...ENVELOPE, ...expected });
  });

  it('does not compile with fields a media type does not take', () => {
    // Never called: the type checker verifies the directives below.
    const compileOnly = (wa: CloudApiClient) => [
      // @ts-expect-error an image takes no filename
      wa.messages.sendImage({ to: TO, id: '1', filename: 'a.png' }),
      // @ts-expect-error audio takes no caption
      wa.messages.sendAudio({ to: TO, id: '1', caption: 'hi' }),
      // @ts-expect-error a sticker takes no caption
      wa.messages.sendSticker({ to: TO, id: '1', caption: 'hi' }),
      // @ts-expect-error media is named by id or link, not both
      wa.messages.sendVideo({ to: TO, id: '1', link: 'https://example.com/v.mp4' }),
      // @ts-expect-error media is named by id or link
      wa.messages.sendDocument({ to: TO, filename: 'a.pdf' }),
      // @ts-expect-error a reaction names its message, so it takes no replyTo
      wa.messages.sendReaction({ to: TO, messageId: 'wamid.A', emoji: 'x', replyTo: 'wamid.B' }),
    ];
    expect(compileOnly).toBeTypeOf('function');
  });
});

describe('messages interactive helpers', () => {
  it('sendReplyButtons builds the button payload with header and footer', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendReplyButtons({
      to: TO,
      header: { type: 'image', id: '300000000000001' },
      body: 'Your appointment is tomorrow at 9am.',
      footer: 'Reply to change it',
      buttons: [
        { id: 'keep', title: 'Keep' },
        { id: 'move', title: 'Reschedule' },
      ],
    });
    expect(sentBody()).toEqual({
      ...ENVELOPE,
      type: 'interactive',
      interactive: {
        type: 'button',
        header: { type: 'image', image: { id: '300000000000001' } },
        body: { text: 'Your appointment is tomorrow at 9am.' },
        footer: { text: 'Reply to change it' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'keep', title: 'Keep' } },
            { type: 'reply', reply: { id: 'move', title: 'Reschedule' } },
          ],
        },
      },
    });
  });

  it('sendList builds sections and rows, with a text header', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendList({
      to: TO,
      header: 'Shipping',
      body: 'How fast do you need it?',
      buttonText: 'Options',
      sections: [
        {
          title: 'Fast',
          rows: [{ id: 'express', title: 'Express', description: 'Next day' }],
        },
        { title: 'Cheap', rows: [{ id: 'ground', title: 'Ground' }] },
      ],
    });
    expect(sentBody()).toEqual({
      ...ENVELOPE,
      type: 'interactive',
      interactive: {
        type: 'list',
        header: { type: 'text', text: 'Shipping' },
        body: { text: 'How fast do you need it?' },
        action: {
          button: 'Options',
          sections: [
            {
              title: 'Fast',
              rows: [{ id: 'express', title: 'Express', description: 'Next day' }],
            },
            { title: 'Cheap', rows: [{ id: 'ground', title: 'Ground' }] },
          ],
        },
      },
    });
  });

  it('sendCtaUrl builds a cta_url action with display text and URL', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendCtaUrl({
      to: TO,
      body: 'Tap to see the dates.',
      displayText: 'See dates',
      url: 'https://example.com/dates',
    });
    expect(sentBody()).toEqual({
      ...ENVELOPE,
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        body: { text: 'Tap to see the dates.' },
        action: {
          name: 'cta_url',
          parameters: { display_text: 'See dates', url: 'https://example.com/dates' },
        },
      },
    });
  });
});

describe('messages reaction, location and contacts', () => {
  it('sendReaction sends the message id and emoji', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendReaction({ to: TO, messageId: 'wamid.IN', emoji: '\u{1F44D}' });
    expect(sentBody()).toEqual({
      ...ENVELOPE,
      type: 'reaction',
      reaction: { message_id: 'wamid.IN', emoji: '\u{1F44D}' },
    });
  });

  it('sendReaction sends an empty emoji as an empty string, which removes the reaction', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendReaction({ to: TO, messageId: 'wamid.IN', emoji: '' });
    expect(sentBody().reaction).toEqual({ message_id: 'wamid.IN', emoji: '' });
  });

  it('sendLocation sends coordinates, name and address', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendLocation({
      to: TO,
      latitude: -33.8568,
      longitude: 151.2153,
      name: 'Opera House',
      address: 'Bennelong Point, Sydney',
    });
    expect(sentBody()).toEqual({
      ...ENVELOPE,
      type: 'location',
      location: {
        latitude: -33.8568,
        longitude: 151.2153,
        name: 'Opera House',
        address: 'Bennelong Point, Sydney',
      },
    });
  });

  it('sendContacts sends contact cards as given', async () => {
    const { wa, sentBody } = client();
    const contacts = [
      {
        name: { formatted_name: 'Ana Silva', first_name: 'Ana' },
        phones: [{ phone: '+15550002222', type: 'WORK' }],
        emails: [{ email: 'ana@example.com' }],
        org: { company: 'Example Co' },
      },
    ];
    await wa.messages.sendContacts({ to: TO, contacts });
    expect(sentBody()).toEqual({ ...ENVELOPE, type: 'contacts', contacts });
  });

  it('sendContacts takes up to LIMITS.contactsPerMessage cards and rejects one more', async () => {
    const card = { name: { formatted_name: 'Ana Silva' } };
    const cards = (n: number) => Array.from({ length: n }, () => card);

    const { wa, sentBody } = client();
    await wa.messages.sendContacts({ to: TO, contacts: cards(LIMITS.contactsPerMessage) });
    expect(sentBody().contacts).toHaveLength(LIMITS.contactsPerMessage);

    const over = client();
    const error = await over.wa.messages
      .sendContacts({ to: TO, contacts: cards(LIMITS.contactsPerMessage + 1) })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues[0]?.path).toEqual(['contacts']);
    expect(over.fetch).not.toHaveBeenCalled();
  });
});

describe('messages request bodies', () => {
  it('parse with OutboundMessageSchema unchanged', async () => {
    const { wa, fetch } = client();
    await wa.messages.sendTemplate({
      to: TO,
      name: 'promo',
      language: 'en_US',
      header: { type: 'document', link: 'https://example.com/a.pdf', filename: 'a.pdf' },
      body: { first_name: 'Ana' },
      buttons: [{ type: 'copy_code', index: 0, couponCode: 'X1' }],
    });
    await wa.messages.sendList({
      to: TO,
      body: 'Pick one',
      buttonText: 'Open',
      sections: [{ rows: [{ id: 'a', title: 'A' }] }],
    });
    for (const call of fetch.mock.calls as unknown as Array<[string, RequestInit]>) {
      const body = JSON.parse(call[1].body as string);
      expect(OutboundMessageSchema.parse(body)).toEqual(body);
    }
  });
});

describe('messages.markRead', () => {
  it('posts a read status for the message and resolves to nothing', async () => {
    const { wa, fetch, sentBody } = client({ success: true });
    await expect(wa.messages.markRead({ messageId: 'wamid.IN' })).resolves.toBeUndefined();
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://graph.facebook.com/v25.0/123/messages',
    );
    expect(sentBody()).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.IN',
    });
  });

  it('adds a typing indicator when asked', async () => {
    const { wa, sentBody } = client({ success: true });
    await wa.messages.markRead({ messageId: 'wamid.IN', typingIndicator: true });
    expect(sentBody().typing_indicator).toEqual({ type: 'text' });
  });

  it('throws UnexpectedResponseError when Meta does not report success', async () => {
    const { wa } = client({ success: false });
    await expect(wa.messages.markRead({ messageId: 'wamid.IN' })).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    );
  });

  it('rejects an empty message id without calling Meta', async () => {
    const { wa, fetch } = client({ success: true });
    await expect(wa.messages.markRead({ messageId: '' })).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is retried after a network failure, unlike a send', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    const wa = new CloudApiClient({
      accessToken: 't',
      phoneNumberId: '123',
      fetch,
      retry: { baseDelayMs: 0, maxDelayMs: 1 },
    });
    await wa.messages.markRead({ messageId: 'wamid.IN' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
