import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuthError,
  CloudApiClient,
  NetworkError,
  PermanentError,
  RateLimitError,
  RecipientError,
  TemplateError,
  ValidationError,
} from '../src/index.js';
import type { SendInputBase, SentMessage } from '../src/resources/messages.js';
import { OutboundMessageSchema, type SendTarget } from '../src/schemas/messages.js';
import { type FakeGraphApi, startFakeGraphApi } from '../src/testing/index.js';

// End to end over real HTTP against the fake Graph API.
describe('send text end to end', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi({ allowedRecipients: ['+15550001111'] });
  });
  afterAll(() => graph.close());
  beforeEach(() => {
    graph.reset();
    wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: { baseDelayMs: 0, maxDelayMs: 5 },
    });
  });

  it('delivers a text message and returns the id Meta assigned', async () => {
    const sent = await wa.messages.sendText({ to: '+15550001111', body: 'Hello from Myna' });

    expect(sent.id).toMatch(/^wamid\./);
    expect(sent.waId).toBe('15550001111');
    expect(graph.accepted).toHaveLength(1);
    expect(graph.accepted[0]).toMatchObject({
      id: sent.id,
      payload: { type: 'text', text: { body: 'Hello from Myna' } },
    });
  });

  it('rejects a recipient outside the test-number allow list with 131030', async () => {
    const error = await wa.messages.sendText({ to: '15559998888', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(RecipientError);
    expect(error.code).toBe(131030);
    expect(error.details).toContain('allowed list');
    expect(error.fbtraceId).toBeTruthy();
  });

  it('maps a bad token to AuthError (190)', async () => {
    const bad = new CloudApiClient({
      accessToken: 'wrong',
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
    });
    const error = await bad.messages.sendText({ to: '15550001111', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(AuthError);
    expect(error.code).toBe(190);
    expect(graph.requests).toHaveLength(1);
  });

  it('maps a wrong phone-number id to 100/33', async () => {
    const wrongId = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: '999',
      baseUrl: graph.baseUrl,
    });
    const error = await wrongId.messages
      .sendText({ to: '15550001111', body: 'hi' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error).toMatchObject({ code: 100, subcode: 33 });
  });

  it('retries through a throughput limit and sends once', async () => {
    graph.failNext({ kind: 'meta-error', status: 400, code: 130429 });
    const sent = await wa.messages.sendText({ to: '15550001111', body: 'hi' });
    expect(sent.id).toMatch(/^wamid\./);
    expect(graph.requests).toHaveLength(2);
    expect(graph.accepted).toHaveLength(1);
  });

  it('surfaces a persistent rate limit as RateLimitError after the retry budget', async () => {
    for (let i = 0; i < 3; i++) graph.failNext({ kind: 'meta-error', status: 400, code: 131056 });
    await expect(wa.messages.sendText({ to: '15550001111', body: 'hi' })).rejects.toBeInstanceOf(
      RateLimitError,
    );
    expect(graph.requests).toHaveLength(3);
  });

  it('does not resend after a dropped connection', async () => {
    graph.failNext({ kind: 'drop-connection' });
    const error = await wa.messages.sendText({ to: '15550001111', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(graph.requests).toHaveLength(1);
  });

  it('does not resend after a gateway error page', async () => {
    graph.failNext({ kind: 'gateway-error', status: 504 });
    const error = await wa.messages.sendText({ to: '15550001111', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(error.retryable).toBe(false);
    expect(error.httpStatus).toBe(504);
    expect(graph.requests).toHaveLength(1);
  });

  it('does not resend after a 503 error page either', async () => {
    graph.failNext({ kind: 'gateway-error', status: 503 });
    const error = await wa.messages.sendText({ to: '15550001111', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(error.retryable).toBe(false);
    expect(error.httpStatus).toBe(503);
    expect(graph.requests).toHaveLength(1);
  });
});

describe('message helpers end to end', () => {
  const TO = '15550001111';
  const USER_ID = 'US.4821093716550274';
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi({ allowedRecipients: [`+${TO}`] });
  });
  afterAll(() => graph.close());
  beforeEach(() => {
    graph.reset();
    wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: { baseDelayMs: 0, maxDelayMs: 5 },
    });
  });

  /** The body the fake received for the only request so far. */
  function sentBody(): Record<string, unknown> {
    expect(graph.requests).toHaveLength(1);
    return graph.requests[0]?.body as Record<string, unknown>;
  }

  /** Rejected before the network: a ValidationError, optionally at `path`, and no request. */
  async function expectRejected(
    attempt: Promise<unknown>,
    path?: ReadonlyArray<PropertyKey>,
  ): Promise<void> {
    const error = await attempt.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ValidationError);
    if (path) expect((error as ValidationError).issues.map((i) => i.path)).toContainEqual(path);
    expect(graph.requests).toEqual([]);
  }

  type Extras = Pick<SendInputBase, 'replyTo' | 'callbackData'>;
  /** Where a helper sends unless a case says otherwise. */
  const BY_PHONE: SendTarget = { to: TO };
  const helpers: ReadonlyArray<
    [
      helper: string,
      type: string,
      send: (wa: CloudApiClient, extras: Extras, target?: SendTarget) => Promise<SentMessage>,
    ]
  > = [
    [
      'sendText',
      'text',
      (wa, x, t = BY_PHONE) => wa.messages.sendText({ ...t, body: 'Hello', ...x }),
    ],
    [
      'sendTemplate',
      'template',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendTemplate({
          ...t,
          name: 'order_update',
          language: 'en_US',
          body: ['Ana'],
          ...x,
        }),
    ],
    [
      'sendImage',
      'image',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendImage({ ...t, link: 'https://example.com/a.png', ...x }),
    ],
    [
      'sendVideo',
      'video',
      (wa, x, t = BY_PHONE) => wa.messages.sendVideo({ ...t, id: '300000000000001', ...x }),
    ],
    [
      'sendDocument',
      'document',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendDocument({ ...t, id: '300000000000002', filename: 'a.pdf', ...x }),
    ],
    [
      'sendAudio',
      'audio',
      (wa, x, t = BY_PHONE) => wa.messages.sendAudio({ ...t, id: '300000000000003', ...x }),
    ],
    [
      'sendSticker',
      'sticker',
      (wa, x, t = BY_PHONE) => wa.messages.sendSticker({ ...t, id: '300000000000004', ...x }),
    ],
    [
      'sendReplyButtons',
      'interactive',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendReplyButtons({
          ...t,
          body: 'Still coming?',
          buttons: [{ id: 'yes', title: 'Yes' }],
          ...x,
        }),
    ],
    [
      'sendList',
      'interactive',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendList({
          ...t,
          body: 'Pick a slot',
          buttonText: 'Slots',
          sections: [{ rows: [{ id: 'am', title: 'Morning' }] }],
          ...x,
        }),
    ],
    [
      'sendCtaUrl',
      'interactive',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendCtaUrl({
          ...t,
          body: 'Track it here',
          displayText: 'Track',
          url: 'https://example.com/track',
          ...x,
        }),
    ],
    [
      'sendReaction',
      'reaction',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendReaction({
          ...t,
          messageId: 'wamid.IN',
          emoji: '\u{1F44D}',
          callbackData: x.callbackData,
        }),
    ],
    [
      'sendLocation',
      'location',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendLocation({ ...t, latitude: 51.5, longitude: -0.12, ...x }),
    ],
    [
      'sendContacts',
      'contacts',
      (wa, x, t = BY_PHONE) =>
        wa.messages.sendContacts({ ...t, contacts: [{ name: { formatted_name: 'Ana' } }], ...x }),
    ],
  ];

  it.each(helpers)(
    '%s sends a valid %s message that the fake accepts once',
    async (_h, type, send) => {
      const sent = await send(wa, {});

      const body = sentBody();
      expect(OutboundMessageSchema.parse(body)).toMatchObject({ type });
      expect(body.type).toBe(type);
      expect(graph.accepted).toHaveLength(1);
      expect(graph.accepted[0]?.id).toBe(sent.id);
      expect(sent).toMatchObject({ waId: TO, userId: undefined });
    },
  );

  it.each(helpers)('%s refuses both to and recipient without a request', async (_h, _t, send) => {
    const both = { to: TO, recipient: USER_ID } as unknown as SendTarget;
    await expectRejected(send(wa, {}, both), ['recipient']);
  });

  it.each(helpers)(
    '%s refuses neither to nor recipient without a request',
    async (_h, _t, send) => {
      await expectRejected(send(wa, {}, {} as unknown as SendTarget), ['to']);
    },
  );

  describe('business-scoped user ids', () => {
    it('refuses a phone number outside the list with 131030 and records no send', async () => {
      const unlisted = await wa.messages
        .sendText({ to: '15559998888', body: 'hi' })
        .catch((e: unknown) => e);
      expect(unlisted).toBeInstanceOf(RecipientError);
      expect(unlisted).toMatchObject({ code: 131030 });
      expect(graph.accepted).toEqual([]);
    });

    it('refuses a business-scoped user id with 131030 while the list is set', async () => {
      const refused = await wa.messages
        .sendText({ recipient: USER_ID, body: 'hi' })
        .catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(RecipientError);
      expect(refused).toMatchObject({ code: 131030, retryable: false });
      expect(graph.accepted).toEqual([]);
    });

    it('are refused before the network when they are not a business-scoped user id', async () => {
      await expectRejected(wa.messages.sendText({ recipient: '15550001111', body: 'hi' }), [
        'recipient',
      ]);
    });
  });

  describe('business-scoped user ids with no allow list', () => {
    let graph: FakeGraphApi;
    let wa: CloudApiClient;

    beforeAll(async () => {
      graph = await startFakeGraphApi();
    });
    afterAll(() => graph.close());
    beforeEach(() => {
      graph.reset();
      wa = new CloudApiClient({
        accessToken: graph.accessToken,
        phoneNumberId: graph.phoneNumberId,
        baseUrl: graph.baseUrl,
        retry: { baseDelayMs: 0, maxDelayMs: 5 },
      });
    });

    /** The body the fake received for the only request so far. */
    function sentBody(): Record<string, unknown> {
      expect(graph.requests).toHaveLength(1);
      return graph.requests[0]?.body as Record<string, unknown>;
    }

    /** POST straight to the fake, skipping the client's own validation. */
    async function post<Answer>(body: unknown): Promise<{ status: number; body: Answer }> {
      const response = await fetch(`${graph.baseUrl}/v25.0/${graph.phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${graph.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Answer };
    }

    const text = { messaging_product: 'whatsapp', type: 'text', text: { body: 'hi' } };

    it('sends to a business-scoped user id when no allow list is set', async () => {
      const sent = await wa.messages.sendText({ recipient: 'US.9000000000000001', body: 'hi' });
      expect(sent.userId).toBe('US.9000000000000001');
      expect(graph.accepted).toHaveLength(1);
    });

    it.each(helpers)(
      '%s sends a %s message to a business-scoped user id in recipient, without to',
      async (_h, type, send) => {
        const sent = await send(wa, {}, { recipient: USER_ID });

        const body = sentBody();
        expect(OutboundMessageSchema.parse(body)).toMatchObject({ type, recipient: USER_ID });
        expect(body).not.toHaveProperty('to');
        expect(graph.accepted[0]?.id).toBe(sent.id);
        expect(sent).toMatchObject({ userId: USER_ID, waId: undefined });
        expect(sent.response.contacts).toEqual([{ input: USER_ID, user_id: USER_ID }]);
      },
    );

    it.each(helpers)(
      '%s keeps callbackData and replyTo when sending to a recipient',
      async (helper, _t, send) => {
        await send(wa, { replyTo: 'wamid.PREV', callbackData: 'order-42' }, { recipient: USER_ID });

        const body = sentBody();
        expect(body).toMatchObject({ recipient: USER_ID, biz_opaque_callback_data: 'order-42' });
        expect(body).not.toHaveProperty('to');
        if (helper === 'sendReaction') expect(body).not.toHaveProperty('context');
        else expect(body.context).toEqual({ message_id: 'wamid.PREV' });
      },
    );

    it('go through the raw send with recipient on the wire and no to', async () => {
      const message = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        recipient: USER_ID,
        type: 'text',
        text: { body: 'Hello' },
      } as const;
      const sent = await wa.messages.send(message);

      expect(graph.requests[0]?.body).toEqual(message);
      expect(sent).toMatchObject({ userId: USER_ID, waId: undefined });
    });

    it('can be a parent business-scoped user id, which carries an ENT segment', async () => {
      const parentScoped = 'US.ENT.4821093716550274';
      const sent = await wa.messages.sendText({ recipient: parentScoped, body: 'hi' });
      expect(sent.userId).toBe(parentScoped);
      expect(sentBody()).toMatchObject({ recipient: parentScoped });
    });

    it('answers a send to recipient with the id as input and user_id, and no wa_id', async () => {
      const answer = await post<{
        messaging_product: string;
        contacts: Array<Record<string, unknown>>;
        messages: Array<{ id: string }>;
      }>({ ...text, recipient: USER_ID });

      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({
        messaging_product: 'whatsapp',
        contacts: [{ input: USER_ID, user_id: USER_ID }],
        messages: [{ id: graph.accepted[0]?.id }],
      });
      expect(answer.body.contacts[0]).not.toHaveProperty('wa_id');
      expect(graph.requests[0]?.body).not.toHaveProperty('to');
    });
  });

  it.each(helpers)(
    '%s maps callbackData and replyTo onto the envelope',
    async (helper, _t, send) => {
      await send(wa, { replyTo: 'wamid.PREV', callbackData: 'order-42' });

      const body = sentBody();
      expect(body.biz_opaque_callback_data).toBe('order-42');
      if (helper === 'sendReaction') expect(body).not.toHaveProperty('context');
      else expect(body.context).toEqual({ message_id: 'wamid.PREV' });
    },
  );

  it.each(helpers)(
    '%s leaves context and callback data out when not given',
    async (_h, _t, send) => {
      await send(wa, {});

      const body = sentBody();
      expect(body).not.toHaveProperty('context');
      expect(body).not.toHaveProperty('biz_opaque_callback_data');
    },
  );

  it.each(helpers)('%s rejects callback data over 512 characters', async (_h, _t, send) => {
    await expectRejected(send(wa, { callbackData: 'x'.repeat(513) }), ['biz_opaque_callback_data']);
  });

  describe('templates', () => {
    it('round-trips a named-parameter template through the schema, and the fake records it', async () => {
      const sent = await wa.messages.sendTemplate({
        to: TO,
        name: 'order_confirmation',
        language: 'en_US',
        header: { type: 'text', text: 'Ana', parameterName: 'customer' },
        body: { first_name: 'Ana', order_number: 'SKBUP2-4CPIG9' },
        buttons: [
          { type: 'url', index: 0, text: 'SKBUP2', parameterName: 'order' },
          { type: 'quick_reply', index: 1, payload: 'stop-updates' },
        ],
      });

      const body = sentBody();
      expect(OutboundMessageSchema.parse(body)).toEqual(body);
      expect(graph.accepted).toEqual([expect.objectContaining({ id: sent.id, payload: body })]);
    });

    it.each([
      ['image', { type: 'image', id: '300000000000001', link: 'https://example.com/a.png' }],
      ['video', { type: 'video', id: '300000000000001', link: 'https://example.com/a.mp4' }],
      ['document', { type: 'document', id: '300000000000001', link: 'https://example.com/a.pdf' }],
    ] as const)('rejects a %s header with both id and link', async (kind, header) => {
      await expectRejected(
        wa.messages.sendTemplate({ to: TO, name: 'promo', language: 'en_US', header } as never),
        ['template', 'components', 0, 'parameters', 0, kind],
      );
    });

    it.each(['image', 'video', 'document'] as const)(
      'rejects a %s header with neither id nor link',
      async (kind) => {
        await expectRejected(
          wa.messages.sendTemplate({
            to: TO,
            name: 'promo',
            language: 'en_US',
            header: { type: kind } as never,
          }),
          ['template', 'components', 0, 'parameters', 0, kind],
        );
      },
    );

    it('rejects a quick-reply button without a payload', async () => {
      await expectRejected(
        wa.messages.sendTemplate({
          to: TO,
          name: 'promo',
          language: 'en_US',
          buttons: [{ type: 'quick_reply', index: 0, payload: '' }],
        }),
        ['template', 'components', 0, 'parameters', 0, 'payload'],
      );
      await expectRejected(
        wa.messages.sendTemplate({
          to: TO,
          name: 'promo',
          language: 'en_US',
          buttons: [{ type: 'quick_reply', index: 0 } as never],
        }),
        ['template', 'components', 0, 'parameters', 0, 'payload'],
      );
    });

    it('rejects two buttons with the same index', async () => {
      await expectRejected(
        wa.messages.sendTemplate({
          to: TO,
          name: 'promo',
          language: 'en_US',
          buttons: [
            { type: 'quick_reply', index: 0, payload: 'a' },
            { type: 'quick_reply', index: 0, payload: 'b' },
          ],
        }),
        ['template', 'components', 1, 'index'],
      );
    });

    it('rejects raw body parameters that mix named and positional values', async () => {
      await expectRejected(
        wa.messages.sendTemplate({
          to: TO,
          name: 'promo',
          language: 'en_US',
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: 'Ana' },
                { type: 'text', parameter_name: 'order_number', text: 'X1' },
              ],
            },
          ],
        }),
        ['template', 'components', 0, 'parameters'],
      );
    });

    it('rejects a location header outside the valid range', async () => {
      await expectRejected(
        wa.messages.sendTemplate({
          to: TO,
          name: 'store_hours',
          language: 'en_US',
          header: { type: 'location', latitude: 91, longitude: 0 },
        }),
        ['template', 'components', 0, 'parameters', 0, 'location', 'latitude'],
      );
    });
  });

  describe('media', () => {
    const media: ReadonlyArray<
      [helper: string, kind: string, send: (ref: object) => Promise<SentMessage>]
    > = [
      ['sendImage', 'image', (ref) => wa.messages.sendImage({ to: TO, ...ref } as never)],
      ['sendVideo', 'video', (ref) => wa.messages.sendVideo({ to: TO, ...ref } as never)],
      ['sendDocument', 'document', (ref) => wa.messages.sendDocument({ to: TO, ...ref } as never)],
      ['sendAudio', 'audio', (ref) => wa.messages.sendAudio({ to: TO, ...ref } as never)],
      ['sendSticker', 'sticker', (ref) => wa.messages.sendSticker({ to: TO, ...ref } as never)],
    ];

    it.each(media)('%s accepts a media id', async (_h, kind, send) => {
      await send({ id: '300000000000001' });
      expect(sentBody()[kind]).toEqual({ id: '300000000000001' });
    });

    it.each(media)('%s accepts an https link', async (_h, kind, send) => {
      await send({ link: 'https://example.com/file' });
      expect(sentBody()[kind]).toEqual({ link: 'https://example.com/file' });
    });

    it.each(media)('%s rejects both id and link', async (_h, kind, send) => {
      await expectRejected(send({ id: '1', link: 'https://example.com/file' }), [kind]);
    });

    it.each(media)('%s rejects neither id nor link', async (_h, kind, send) => {
      await expectRejected(send({}), [kind]);
    });

    it.each(media)('%s rejects a link that is not https', async (_h, kind, send) => {
      await expectRejected(send({ link: 'http://example.com/file' }), [kind, 'link']);
      await expectRejected(send({ link: 'data:image/png;base64,iVBORw0KGgo=' }), [kind, 'link']);
      await expectRejected(send({ link: '/relative/file' }), [kind, 'link']);
    });

    it.each(media.slice(0, 3))(
      '%s rejects a caption over 1024 characters',
      async (_h, kind, send) => {
        await expectRejected(send({ id: '1', caption: 'x'.repeat(1025) }), [kind, 'caption']);
      },
    );
  });

  describe('reply buttons', () => {
    const buttons = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: `b${i}`, title: `Option ${i}` }));
    const send = (overrides: Record<string, unknown>) =>
      wa.messages.sendReplyButtons({ to: TO, body: 'Choose', buttons: buttons(1), ...overrides });

    it.each([1, 2, 3])('accepts %i buttons', async (n) => {
      await send({ buttons: buttons(n) });
      expect(graph.accepted).toHaveLength(1);
    });

    it.each([0, 4])('rejects %i buttons', async (n) => {
      await expectRejected(send({ buttons: buttons(n) }), ['interactive', 'action', 'buttons']);
    });

    it.each([
      [
        'a title over 20 characters',
        { buttons: [{ id: 'a', title: 'x'.repeat(21) }] },
        ['interactive', 'action', 'buttons', 0, 'reply', 'title'],
      ],
      [
        'an id over 256 characters',
        { buttons: [{ id: 'x'.repeat(257), title: 'A' }] },
        ['interactive', 'action', 'buttons', 0, 'reply', 'id'],
      ],
      [
        'duplicate ids',
        {
          buttons: [
            { id: 'same', title: 'A' },
            { id: 'same', title: 'B' },
          ],
        },
        ['interactive', 'action', 'buttons', 1, 'reply', 'id'],
      ],
      ['a body over 1024 characters', { body: 'x'.repeat(1025) }, ['interactive', 'body', 'text']],
      [
        'a header over 60 characters',
        { header: { type: 'text', text: 'x'.repeat(61) } },
        ['interactive', 'header', 'text'],
      ],
      [
        'a footer over 60 characters',
        { footer: 'x'.repeat(61) },
        ['interactive', 'footer', 'text'],
      ],
    ])('rejects %s', async (_label, overrides, path) => {
      await expectRejected(send(overrides), path);
    });
  });

  describe('lists', () => {
    const rows = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, title: `Row ${i}` }));
    const send = (sections: ReadonlyArray<object>, overrides: Record<string, unknown> = {}) =>
      wa.messages.sendList({
        to: TO,
        body: 'Pick one',
        buttonText: 'Open',
        sections: sections as never,
        ...overrides,
      });

    it('accepts 10 rows across two sections', async () => {
      await send([
        { title: 'A', rows: rows(5, 'a') },
        { title: 'B', rows: rows(5, 'b') },
      ]);
      expect(graph.accepted).toHaveLength(1);
    });

    it('accepts a body longer than a reply-buttons message allows', async () => {
      await send([{ rows: rows(1, 'a') }], { body: 'x'.repeat(4096) });
      expect(graph.accepted).toHaveLength(1);
    });

    it('rejects 11 rows across two sections, counting rows in total', async () => {
      await expectRejected(
        send([
          { title: 'A', rows: rows(5, 'a') },
          { title: 'B', rows: rows(6, 'b') },
        ]),
        ['interactive', 'action', 'sections'],
      );
    });

    it.each([
      [
        'an empty section',
        [{ title: 'A', rows: [] }],
        ['interactive', 'action', 'sections', 0, 'rows'],
      ],
      [
        'a row title over 24 characters',
        [{ rows: [{ id: 'a', title: 'x'.repeat(25) }] }],
        ['interactive', 'action', 'sections', 0, 'rows', 0, 'title'],
      ],
      [
        'a row description over 72 characters',
        [{ rows: [{ id: 'a', title: 'A', description: 'x'.repeat(73) }] }],
        ['interactive', 'action', 'sections', 0, 'rows', 0, 'description'],
      ],
      [
        'a section without a title in a list of several',
        [{ rows: rows(1, 'a') }, { title: 'B', rows: rows(1, 'b') }],
        ['interactive', 'action', 'sections', 0, 'title'],
      ],
      [
        'duplicate row ids',
        [
          { title: 'A', rows: rows(1, 'a') },
          { title: 'B', rows: rows(1, 'a') },
        ],
        ['interactive', 'action', 'sections', 1, 'rows', 0, 'id'],
      ],
    ])('rejects %s', async (_label, sections, path) => {
      await expectRejected(send(sections), path);
    });
  });

  describe('CTA URL', () => {
    it('sends a cta_url action with display text and URL', async () => {
      await wa.messages.sendCtaUrl({
        to: TO,
        header: { type: 'text', text: 'New dates' },
        body: 'Tap to see them.',
        footer: 'Subject to change',
        displayText: 'See dates',
        url: 'https://example.com/dates',
      });
      expect(sentBody().interactive).toMatchObject({
        type: 'cta_url',
        action: {
          name: 'cta_url',
          parameters: { display_text: 'See dates', url: 'https://example.com/dates' },
        },
      });
    });

    it.each(['http://example.com/dates', 'javascript:alert(1)', 'example.com/dates'])(
      'rejects the URL %s',
      async (url) => {
        await expectRejected(
          wa.messages.sendCtaUrl({ to: TO, body: 'Tap', displayText: 'Go', url }),
          ['interactive', 'action', 'parameters', 'url'],
        );
      },
    );
  });

  describe('raw send', () => {
    it('delivers an interactive flow message with unknown fields unchanged', async () => {
      const message = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: TO,
        type: 'interactive',
        future_top_level: { enabled: true },
        interactive: {
          type: 'flow',
          body: { text: 'Book your visit' },
          action: {
            name: 'flow',
            parameters: {
              flow_message_version: '3',
              flow_name: 'appointment_booking',
              flow_cta: 'Book',
              flow_token: 'opaque-token-7',
              future_nested: ['a', 1],
            },
          },
        },
      } as const;
      const sent = await wa.messages.send(message);

      expect(graph.requests[0]?.body).toEqual(message);
      expect(graph.accepted[0]?.id).toBe(sent.id);
    });
  });

  describe('the fake', () => {
    type ErrorAnswer = { error: { code: number; error_data: { details: string } } };

    /** POST straight to the fake, skipping the client's own validation. */
    async function post<Answer = ErrorAnswer>(
      body: unknown,
    ): Promise<{ status: number; body: Answer }> {
      const response = await fetch(`${graph.baseUrl}/v25.0/${graph.phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${graph.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Answer };
    }

    it('answers a send the schema rejects with 100 and the field in details', async () => {
      const answer = await post({
        messaging_product: 'whatsapp',
        to: TO,
        type: 'template',
        template: {
          name: 'promo',
          language: { code: 'en_US' },
          components: [
            {
              type: 'button',
              sub_type: 'quick_reply',
              index: 0,
              parameters: [{ type: 'payload' }],
            },
          ],
        },
      });
      expect(answer.status).toBe(400);
      expect(answer.body.error.code).toBe(100);
      expect(answer.body.error.error_data.details).toMatch(
        /^template\.components\.0\.parameters\.0\.payload: /,
      );
      expect(graph.accepted).toEqual([]);
    });

    describe('for a business-scoped user id', () => {
      const text = { messaging_product: 'whatsapp', type: 'text', text: { body: 'hi' } };

      it('answers a send to a phone number as before, with wa_id and no user_id', async () => {
        const answer = await post<{ contacts: Array<Record<string, unknown>> }>({
          ...text,
          to: `+${TO}`,
        });

        expect(answer.status).toBe(200);
        expect(answer.body.contacts).toEqual([{ input: `+${TO}`, wa_id: TO }]);
      });

      it('refuses a send naming both to and recipient with 100, although Meta accepts it', async () => {
        const answer = await post({ ...text, to: TO, recipient: USER_ID });

        expect(answer.status).toBe(400);
        expect(answer.body.error.code).toBe(100);
        expect(answer.body.error.error_data.details).toMatch(/^(to|recipient): /);
        expect(graph.accepted).toEqual([]);
      });

      it('refuses a send naming neither with 100', async () => {
        const answer = await post(text);

        expect(answer.status).toBe(400);
        expect(answer.body.error.code).toBe(100);
        expect(answer.body.error.error_data.details).toMatch(/^(to|recipient): /);
        expect(graph.accepted).toEqual([]);
      });

      it('refuses a recipient that is not shaped like a business-scoped user id with 100', async () => {
        const answer = await post({ ...text, recipient: TO });

        expect(answer.status).toBe(400);
        expect(answer.body.error.error_data.details).toMatch(/^recipient: /);
        expect(graph.accepted).toEqual([]);
      });
    });

    it('answers a mark-as-read request without a message id with 100', async () => {
      const answer = await post({ messaging_product: 'whatsapp', status: 'read' });
      expect(answer.status).toBe(400);
      expect(answer.body.error.error_data.details).toMatch(/^message_id: /);
      expect(graph.readReceipts).toEqual([]);
    });
  });

  describe('reaction, location and contacts', () => {
    it('sends an empty emoji, which removes the reaction', async () => {
      await wa.messages.sendReaction({ to: TO, messageId: 'wamid.IN', emoji: '' });
      expect(sentBody().reaction).toEqual({ message_id: 'wamid.IN', emoji: '' });
    });

    it.each([
      ['a latitude above 90', { latitude: 90.5, longitude: 0 }, 'latitude'],
      ['a latitude below -90', { latitude: -91, longitude: 0 }, 'latitude'],
      ['a longitude above 180', { latitude: 0, longitude: 180.1 }, 'longitude'],
      ['a longitude below -180', { latitude: 0, longitude: -181 }, 'longitude'],
    ])('rejects %s', async (_label, coordinates, field) => {
      await expectRejected(wa.messages.sendLocation({ to: TO, ...coordinates }), [
        'location',
        field,
      ]);
    });

    it('accepts the edges of the coordinate range', async () => {
      await wa.messages.sendLocation({ to: TO, latitude: -90, longitude: 180 });
      expect(graph.accepted).toHaveLength(1);
    });

    it('rejects an empty contact list', async () => {
      await expectRejected(wa.messages.sendContacts({ to: TO, contacts: [] }), ['contacts']);
    });

    it('rejects a contact without a formatted name', async () => {
      await expectRejected(
        wa.messages.sendContacts({ to: TO, contacts: [{ name: { first_name: 'Ana' } } as never] }),
        ['contacts', 0, 'name', 'formatted_name'],
      );
    });

    it('passes every other contact field through unchanged', async () => {
      const contact = {
        name: { formatted_name: 'Ana Silva', first_name: 'Ana', last_name: 'Silva' },
        birthday: '1990-04-01',
        phones: [{ phone: '+15550002222', type: 'CELL', wa_id: '15550002222' }],
        emails: [{ email: 'ana@example.com', type: 'WORK' }],
        addresses: [{ street: '1 Main St', city: 'Springfield', country_code: 'US', type: 'HOME' }],
        org: { company: 'Example Co', department: 'Support', title: 'Lead' },
        urls: [{ url: 'https://example.com', type: 'WORK' }],
        future_field: { nested: true },
      };
      await wa.messages.sendContacts({ to: TO, contacts: [contact] });
      expect(sentBody().contacts).toEqual([contact]);
    });
  });

  describe('markRead', () => {
    it('records a read receipt, not an accepted message, and resolves to nothing', async () => {
      await expect(wa.messages.markRead({ messageId: 'wamid.IN' })).resolves.toBeUndefined();

      expect(graph.requests[0]).toMatchObject({
        method: 'POST',
        path: `/v25.0/${graph.phoneNumberId}/messages`,
        body: { messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.IN' },
      });
      expect(graph.readReceipts).toEqual([expect.objectContaining({ id: 'wamid.IN' })]);
      expect(graph.accepted).toEqual([]);
    });

    it('sends the typing indicator when asked', async () => {
      await wa.messages.markRead({ messageId: 'wamid.IN', typingIndicator: true });
      expect(graph.readReceipts[0]?.payload).toEqual({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: 'wamid.IN',
        typing_indicator: { type: 'text' },
      });
    });

    it('retries after a dropped connection and succeeds', async () => {
      graph.failNext({ kind: 'drop-connection' });
      await wa.messages.markRead({ messageId: 'wamid.IN' });
      expect(graph.requests).toHaveLength(2);
      expect(graph.readReceipts).toHaveLength(1);
    });

    it('is not subject to the recipient allow list', async () => {
      // The fake in this suite accepts sends to one recipient only.
      await expect(wa.messages.sendText({ to: '15559998888', body: 'hi' })).rejects.toBeInstanceOf(
        RecipientError,
      );
      await wa.messages.markRead({ messageId: 'wamid.FROM_SOMEONE_ELSE' });
      expect(graph.readReceipts).toHaveLength(1);
    });

    it('rejects an empty message id without a request', async () => {
      await expectRejected(wa.messages.markRead({ messageId: '' }), ['message_id']);
    });
  });
});

describe('template sends against a fake with strict templates', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi({
      strictTemplates: true,
      templates: [
        {
          id: '400000000000001',
          name: 'order_update',
          language: 'en_US',
          status: 'APPROVED',
          category: 'UTILITY',
          components: [{ type: 'BODY', text: 'Hi {{1}}' }],
        },
        {
          id: '400000000000002',
          name: 'login_code',
          language: 'en_US',
          status: 'APPROVED',
          category: 'AUTHENTICATION',
          components: [
            { type: 'BODY', add_security_recommendation: true },
            {
              type: 'BUTTONS',
              buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copy code' }],
            },
          ],
        },
      ],
    });
    wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: false,
    });
  });
  afterAll(() => graph.close());
  beforeEach(() => graph.reset());

  it('accepts a template the business account holds in that language', async () => {
    await wa.messages.sendTemplate({
      to: '15550001111',
      name: 'order_update',
      language: 'en_US',
      body: ['Ana'],
    });
    expect(graph.accepted).toHaveLength(1);
  });

  it.each([
    ['an unknown template', 'no_such_template', 'en_US'],
    ['a language the template is not in', 'order_update', 'pt_BR'],
  ])('answers %s with 132001', async (_label, name, language) => {
    const error = await wa.messages
      .sendTemplate({ to: '15550001111', name, language })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TemplateError);
    expect(error).toMatchObject({ code: 132001 });
    expect(graph.accepted).toEqual([]);
  });

  describe('an authentication template', () => {
    const login = { name: 'login_code', language: 'en_US', body: ['482913'] };
    const USER_ID = 'US.4821093716550274';

    it('is accepted by phone number', async () => {
      const sent = await wa.messages.sendTemplate({ to: '15550001111', ...login });
      expect(sent.waId).toBe('15550001111');
      expect(graph.accepted).toHaveLength(1);
    });

    it('is refused for a business-scoped user id with 131062 as a RecipientError', async () => {
      const error = await wa.messages
        .sendTemplate({ recipient: USER_ID, ...login })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(RecipientError);
      expect(error).toMatchObject({ code: 131062, retryable: false });
      expect(graph.accepted).toEqual([]);
    });

    it('is not what makes other templates refuse a business-scoped user id', async () => {
      const sent = await wa.messages.sendTemplate({
        recipient: USER_ID,
        name: 'order_update',
        language: 'en_US',
        body: ['Ana'],
      });
      expect(sent.userId).toBe(USER_ID);
      expect(graph.accepted).toHaveLength(1);
    });

    it('is not refused for a business-scoped user id when the fake is not strict', async () => {
      const lenient = await startFakeGraphApi();
      try {
        const client = new CloudApiClient({
          accessToken: lenient.accessToken,
          phoneNumberId: lenient.phoneNumberId,
          baseUrl: lenient.baseUrl,
          retry: false,
        });
        const sent = await client.messages.sendTemplate({ recipient: USER_ID, ...login });
        expect(sent.userId).toBe(USER_ID);
      } finally {
        await lenient.close();
      }
    });
  });
});
