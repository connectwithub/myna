import { MynaError, ValidationError } from '@mynakit/cloud-api';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  type ClassifiedWebhookError,
  computeSignature,
  type DedupeStore,
  type MessageEvent,
  WEBHOOK_DEFAULTS,
  type WebhookErrorContext,
  type WebhookEvent,
  type WebhookRequest,
  WebhookRouter,
  type WebhookRouterOptions,
  WebhookSignatureError,
} from '../src/index.js';
import { answerHandshake } from '../src/router/handshake.js';

const SECRET = 'test-app-secret';
const NEXT_SECRET = 'next-app-secret';
const TOKEN = 'test-verify-token';
const USER = '15550001111';
const METADATA = { display_phone_number: '15550000000', phone_number_id: '100000000000001' };
const encoder = new TextEncoder();

function envelope(changes: ReadonlyArray<unknown>) {
  return { object: 'whatsapp_business_account', entry: [{ id: '200000000000001', changes }] };
}

function messages(value: Record<string, unknown>) {
  return {
    field: 'messages',
    value: { messaging_product: 'whatsapp', metadata: METADATA, ...value },
  };
}

function text(id: string, body = 'Hello') {
  return { from: USER, id, timestamp: '1790000000', type: 'text', text: { body } };
}

function status(id: string, value: string) {
  return { id, status: value, timestamp: '1790000001', recipient_id: USER };
}

/** One text message and one status for it. */
const PAYLOAD = envelope([
  messages({
    contacts: [{ profile: { name: 'Test User' }, wa_id: USER }],
    messages: [text('wamid.in1')],
    statuses: [status('wamid.out1', 'delivered')],
  }),
]);

interface PostOptions {
  /** The secret to sign with; default the router's. */
  secret?: string | undefined;
  /** The header value to send instead of a signature, or `null` for none. */
  signature?: string | ReadonlyArray<string> | null | undefined;
}

/** A signed POST of `body`: a payload is serialised, a string or bytes are sent as they are. */
function post(body: unknown, options: PostOptions = {}): WebhookRequest {
  const rawBody =
    body instanceof Uint8Array
      ? body
      : encoder.encode(typeof body === 'string' ? body : JSON.stringify(body));
  const signature =
    options.signature === undefined
      ? computeSignature(rawBody, options.secret ?? SECRET)
      : options.signature;
  return {
    method: 'POST',
    url: '/webhooks',
    headers: {
      'content-type': 'application/json',
      ...(signature === null ? {} : { 'x-hub-signature-256': signature }),
    },
    rawBody,
  };
}

function get(query: string): WebhookRequest {
  return { method: 'GET', url: `/webhooks?${query}`, headers: {} };
}

/** A router whose `onError` calls are recorded instead of logged. */
function setup(options: Partial<WebhookRouterOptions> = {}) {
  const errors: Array<{ error: unknown; context: WebhookErrorContext }> = [];
  const router = new WebhookRouter({
    appSecret: SECRET,
    verifyToken: TOKEN,
    onError: (error, context) => {
      errors.push({ error, context });
    },
    ...options,
  });
  const seen: WebhookEvent[] = [];
  router.on('*', (event) => {
    seen.push(event);
  });
  return { router, errors, seen };
}

/** A store that records its calls and delegates to a set. */
function spyStore(): DedupeStore & { calls: string[] } {
  const keys = new Set<string>();
  const calls: string[] = [];
  return {
    calls,
    claim: async (key) => {
      calls.push(`claim ${key}`);
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
    release: async (key) => {
      calls.push(`release ${key}`);
      keys.delete(key);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('new WebhookRouter', () => {
  it.each<[string, Partial<WebhookRouterOptions>]>([
    ['no app secret', { appSecret: [] }],
    ['three app secrets', { appSecret: ['a', 'b', 'c'] }],
    ['an empty app secret', { appSecret: '' }],
    ['an empty secret beside a valid one', { appSecret: [SECRET, ''] }],
    ['an empty verify token', { verifyToken: '' }],
    ['a store without release', { dedupe: { claim: async () => true } as unknown as DedupeStore }],
    ['an unknown dedupe failure mode', { dedupeFailure: 'ignore' as 'open' }],
    ['an unknown dispatch mode', { dispatch: 'later' as 'await' }],
    ['a negative dispatch budget', { dispatchBudgetMs: -1 }],
    ['a dispatch budget too long for a timer', { dispatchBudgetMs: 2 ** 31 }],
    ['a zero TTL', { dedupeTtlSeconds: 0 }],
    ['a body cap of zero', { maxBodyBytes: 0 }],
    ['a fractional body cap', { maxBodyBytes: 10.5 }],
    ['an onError that is not a function', { onError: 'log' as unknown as () => void }],
  ])('throws for %s', (_name, options) => {
    expect(() => new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN, ...options })).toThrow(
      MynaError,
    );
  });

  it('accepts one secret or two', () => {
    expect(() => new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN })).not.toThrow();
    expect(
      () => new WebhookRouter({ appSecret: [SECRET, NEXT_SECRET], verifyToken: TOKEN }),
    ).not.toThrow();
  });

  it('names no secret in its errors', () => {
    try {
      new WebhookRouter({
        appSecret: ['first-secret', 'second-secret', 'third-secret'],
        verifyToken: TOKEN,
      });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toMatch(/first-secret|second-secret|third-secret/);
    }
  });
});

describe('WebhookRouter.maxBodyBytes', () => {
  it('defaults to WEBHOOK_DEFAULTS.maxBodyBytes', () => {
    expect(setup().router.maxBodyBytes).toBe(WEBHOOK_DEFAULTS.maxBodyBytes);
  });

  it('takes the configured cap', () => {
    expect(setup({ maxBodyBytes: 1024 }).router.maxBodyBytes).toBe(1024);
  });
});

describe('WebhookRouter.handle: the handshake', () => {
  const VALID = `hub.mode=subscribe&hub.verify_token=${TOKEN}&hub.challenge=1158201444`;

  it('echoes the challenge as plain text when the mode and token match', async () => {
    const response = await setup().router.handle(get(VALID));
    expect(response).toEqual({
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' },
      body: '1158201444',
    });
  });

  const query = (overrides: Record<string, string | null>) => {
    const params = new URLSearchParams(VALID);
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) params.delete(name);
      else params.set(name, value);
    }
    return params.toString();
  };

  it.each<[string, string, number]>([
    ['a wrong token of the same length', query({ 'hub.verify_token': 'test-verify-tokeN' }), 403],
    ['a wrong token of a different length', query({ 'hub.verify_token': 'short' }), 403],
    ['no token', query({ 'hub.verify_token': null }), 403],
    ['an empty token', query({ 'hub.verify_token': '' }), 403],
    ['a mode other than subscribe', query({ 'hub.mode': 'unsubscribe' }), 403],
    ['no mode', query({ 'hub.mode': null }), 403],
    [
      'a wrong token and no challenge',
      query({ 'hub.verify_token': 'x', 'hub.challenge': null }),
      403,
    ],
    ['no challenge', query({ 'hub.challenge': null }), 400],
    ['an empty challenge', query({ 'hub.challenge': '' }), 400],
    ['a challenge of 257 characters', query({ 'hub.challenge': 'c'.repeat(257) }), 400],
    ['a challenge of 256 characters', query({ 'hub.challenge': 'c'.repeat(256) }), 200],
    ['a repeated token', `${VALID}&hub.verify_token=${TOKEN}`, 403],
    ['a repeated challenge', `${VALID}&hub.challenge=2`, 400],
  ])(
    'answers %s with %i, whether the query comes from the URL or from query',
    async (_name, search, expected) => {
      const { router } = setup();
      const params = new URLSearchParams(search);
      const record: Record<string, string | string[]> = {};
      for (const name of new Set(params.keys())) {
        const values = params.getAll(name);
        record[name] = values.length === 1 ? (values[0] as string) : values;
      }
      const answers = await Promise.all([
        router.handle(get(search)),
        router.handle({ method: 'GET', url: '/ignored?hub.mode=x', query: params, headers: {} }),
        router.handle({ method: 'GET', query: record, headers: {} }),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([expected, expected, expected]);
      if (expected !== 200) {
        for (const answer of answers) expect(answer.body).not.toContain(TOKEN);
      }
    },
  );

  it('reads the query from an absolute URL and ignores a fragment', async () => {
    const response = await setup().router.handle({
      method: 'get',
      url: `https://example.test/webhooks?${VALID}#section`,
      headers: {},
    });
    expect(response.status).toBe(200);
    expect(response.body).toBe('1158201444');
  });

  it('refuses a GET without a query', async () => {
    expect(
      (await setup().router.handle({ method: 'GET', url: '/webhooks', headers: {} })).status,
    ).toBe(403);
    expect((await setup().router.handle({ method: 'GET', headers: {} })).status).toBe(403);
  });
});

describe('answerHandshake', () => {
  it('compares the verify token and echoes the challenge', () => {
    const params = new URLSearchParams({
      'hub.mode': 'subscribe',
      'hub.verify_token': 't',
      'hub.challenge': '42',
    });
    expect(answerHandshake(params, 't')).toMatchObject({ status: 200, body: '42' });
    expect(answerHandshake(params, 'u')).toMatchObject({ status: 403 });
  });
});

describe('WebhookRouter.handle: methods', () => {
  it.each(['PUT', 'HEAD', 'OPTIONS', 'DELETE', 'PATCH'])(
    'answers %s with 405 and allow: GET, POST',
    async (method) => {
      const response = await setup().router.handle({ method, url: '/webhooks', headers: {} });
      expect(response.status).toBe(405);
      expect(response.headers.allow).toBe('GET, POST');
    },
  );

  it('accepts a method in lower case', async () => {
    const request = { ...post(PAYLOAD), method: 'post' };
    expect((await setup().router.handle(request)).status).toBe(200);
  });
});

describe('WebhookRouter.handle: accepting signatures', () => {
  it('answers a signed POST with an empty 200 and runs the handlers once per event', async () => {
    const { router, seen, errors } = setup();
    const response = await router.handle(post(PAYLOAD));
    expect(response).toEqual({ status: 200, headers: {}, body: '' });
    expect(seen.map((event) => event.name)).toEqual(['message.text', 'status.delivered']);
    expect(errors).toEqual([]);
  });

  it('accepts a body signed with either secret during a rotation, and refuses a third', async () => {
    const { router, seen } = setup({ appSecret: [SECRET, NEXT_SECRET] });
    const first = envelope([messages({ messages: [text('wamid.a')] })]);
    const second = envelope([messages({ messages: [text('wamid.b')] })]);
    const third = envelope([messages({ messages: [text('wamid.c')] })]);
    expect((await router.handle(post(first, { secret: SECRET }))).status).toBe(200);
    expect((await router.handle(post(second, { secret: NEXT_SECRET }))).status).toBe(200);
    expect((await router.handle(post(third, { secret: 'third-secret' }))).status).toBe(401);
    expect(seen.map((event) => (event as MessageEvent).messageId)).toEqual(['wamid.a', 'wamid.b']);
  });

  it('finds the signature header in any letter case and in a fetch Headers', async () => {
    const { router, seen } = setup({ dedupe: false });
    const request = post(PAYLOAD);
    const signature = computeSignature(request.rawBody as Uint8Array, SECRET);
    const upper = { ...request, headers: { 'X-Hub-Signature-256': signature } };
    const headers = new Headers({ 'X-Hub-Signature-256': signature });
    expect((await router.handle(upper)).status).toBe(200);
    expect((await router.handle({ ...request, headers })).status).toBe(200);
    expect(
      (await router.handle({ ...request, headers: { 'x-hub-signature-256': [signature] } })).status,
    ).toBe(200);
    expect(seen).toHaveLength(6);
  });
});

describe('WebhookRouter.handle: refusing signatures', () => {
  const MARKER = 'body-marker-7f3a';
  const BODY = envelope([messages({ messages: [text('wamid.secret', MARKER)] })]);
  const signed = computeSignature(encoder.encode(JSON.stringify(BODY)), SECRET);
  const wrong = computeSignature(encoder.encode(JSON.stringify(BODY)), 'wrong-secret');

  it.each<[string, PostOptions['signature'] | Headers, 'missing' | 'malformed' | 'mismatch']>([
    ['no header', null, 'missing'],
    ['an empty header', '', 'missing'],
    ['two header values', [signed, signed], 'malformed'],
    [
      'two values in a fetch Headers',
      new Headers([
        ['x-hub-signature-256', signed],
        ['x-hub-signature-256', signed],
      ]),
      'malformed',
    ],
    ['a sha1= header', `sha1=${'a'.repeat(40)}`, 'malformed'],
    ['sha256= and 63 hex digits', `sha256=${'a'.repeat(63)}`, 'malformed'],
    ['sha256= and 65 hex digits', `sha256=${'a'.repeat(65)}`, 'malformed'],
    ['sha256= and non-hex digits', `sha256=${'z'.repeat(64)}`, 'malformed'],
    ['a well-formed wrong signature', wrong, 'mismatch'],
  ])('answers %s with 401 and dispatches nothing', async (_name, signature, reason) => {
    const store = spyStore();
    const { router, seen, errors } = setup({ dedupe: store });
    const request =
      signature instanceof Headers
        ? { ...post(BODY), headers: signature }
        : post(BODY, { signature: signature as PostOptions['signature'] });
    const response = await router.handle(request);
    expect(response.status).toBe(401);
    expect(response.body).not.toContain(MARKER);
    expect(seen).toEqual([]);
    expect(store.calls).toEqual([]);
    expect(errors).toHaveLength(1);
    const [{ error, context }] = errors as [(typeof errors)[number]];
    expect(error).toBeInstanceOf(WebhookSignatureError);
    expect((error as WebhookSignatureError).reason).toBe(reason);
    expect(context).toEqual({ phase: 'signature' });
    for (const text of [String(error), (error as Error).stack ?? '', JSON.stringify(context)]) {
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain(SECRET);
    }
  });

  it('does not parse a body with a bad signature, even an unreadable one', async () => {
    const { router, errors } = setup();
    const response = await router.handle(post(new Uint8Array([0xff, 0xfe]), { signature: wrong }));
    expect(response.status).toBe(401);
    expect(errors.map((entry) => entry.context.phase)).toEqual(['signature']);
  });
});

describe('WebhookRouter.handle: raw bytes', () => {
  it('refuses a signature computed over the same JSON with different whitespace', async () => {
    const { router, seen } = setup();
    const compact = JSON.stringify(PAYLOAD);
    const reserialised = JSON.stringify(JSON.parse(compact), null, 2);
    const signature = computeSignature(reserialised, SECRET);
    const response = await router.handle(post(compact, { signature }));
    expect(response.status).toBe(401);
    expect(seen).toEqual([]);
  });

  it('verifies escaped non-ASCII text over its exact bytes and decodes it for the handler', async () => {
    const { router, seen } = setup();
    const escaped = JSON.stringify(
      envelope([messages({ messages: [text('wamid.esc', 'café 😀')] })]),
    ).replace(/[\u0080-￿]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
    expect(escaped).toContain('caf\\u00e9 \\ud83d\\ude00');
    const bytes = encoder.encode(escaped);
    expect(bytes.every((byte) => byte < 0x80)).toBe(true);
    expect((await router.handle(post(bytes))).status).toBe(200);
    expect((seen[0] as MessageEvent<'text'>).text).toBe('café 😀');
  });

  it('verifies raw UTF-8 text over its exact bytes', async () => {
    const { router, seen } = setup();
    const bytes = encoder.encode(
      JSON.stringify(envelope([messages({ messages: [text('wamid.utf8', 'é😀')] })])),
    );
    expect((await router.handle(post(bytes))).status).toBe(200);
    expect((seen[0] as MessageEvent<'text'>).text).toBe('é😀');
  });

  it('verifies a body that is a view into a larger buffer', async () => {
    const { router, seen } = setup();
    const bytes = encoder.encode(JSON.stringify(PAYLOAD));
    const backing = new Uint8Array(bytes.length + 20);
    backing.set(bytes, 10);
    const view = backing.subarray(10, 10 + bytes.length);
    const request = { ...post(PAYLOAD), rawBody: view };
    expect((await router.handle(request)).status).toBe(200);
    expect(seen).toHaveLength(2);
  });

  it.each<[string, unknown]>([
    ['no body', undefined],
    ['a string', JSON.stringify(PAYLOAD)],
    ['a parsed object', PAYLOAD],
  ])(
    'answers 500 for %s instead of bytes and reports the raw-body requirement',
    async (_name, rawBody) => {
      const store = spyStore();
      const { router, seen, errors } = setup({ dedupe: store });
      const request = { ...post(PAYLOAD), rawBody } as WebhookRequest;
      const response = await router.handle(request);
      expect(response.status).toBe(500);
      expect(seen).toEqual([]);
      expect(store.calls).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.context).toEqual({ phase: 'adapter' });
      expect(String(errors[0]?.error)).toMatch(/raw bytes.*Uint8Array/);
      expect(String(errors[0]?.error)).not.toContain('wamid.in1');
    },
  );
});

describe('WebhookRouter.handle: the body cap', () => {
  /** A valid payload padded with JSON whitespace to exactly `size` bytes. */
  function padded(size: number): Uint8Array {
    const json = JSON.stringify(PAYLOAD);
    return encoder.encode(json + ' '.repeat(size - json.length));
  }

  it('answers 413 for one byte over the cap before checking the signature', async () => {
    const store = spyStore();
    const { router, seen, errors } = setup({ dedupe: store });
    const signedTooLarge = post(padded(WEBHOOK_DEFAULTS.maxBodyBytes + 1));
    const unsignedTooLarge = post(padded(WEBHOOK_DEFAULTS.maxBodyBytes + 1), { signature: null });
    expect((await router.handle(signedTooLarge)).status).toBe(413);
    expect((await router.handle(unsignedTooLarge)).status).toBe(413);
    expect(seen).toEqual([]);
    expect(store.calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('processes a body of exactly the cap', async () => {
    const { router, seen } = setup();
    expect((await router.handle(post(padded(WEBHOOK_DEFAULTS.maxBodyBytes)))).status).toBe(200);
    expect(seen).toHaveLength(2);
  });

  it('processes a 3 MiB body, the size Meta documents', async () => {
    const { router, seen } = setup();
    expect((await router.handle(post(padded(3 * 1024 * 1024)))).status).toBe(200);
    expect(seen).toHaveLength(2);
  });

  it('applies a configured cap', async () => {
    const { router } = setup({ maxBodyBytes: 1024 });
    expect((await router.handle(post(padded(1025)))).status).toBe(413);
    expect((await router.handle(post(padded(1024)))).status).toBe(200);
  });
});

describe('WebhookRouter.handle: always 200 after a valid signature', () => {
  const TWO = envelope([messages({ messages: [text('wamid.1'), text('wamid.2')] })]);

  it('reports a throwing handler and still runs the other handlers and events', async () => {
    const { router, errors } = setup();
    const boom = new Error('handler failed');
    const calls: string[] = [];
    router.on('message.text', (event) => {
      calls.push(`first ${event.messageId}`);
      throw boom;
    });
    router.on('message.text', async (event) => {
      calls.push(`second ${event.messageId}`);
      throw boom;
    });
    router.on('message', (event) => {
      calls.push(`third ${event.messageId}`);
    });
    const response = await router.handle(post(TWO));
    expect(response.status).toBe(200);
    expect(calls).toEqual([
      'first wamid.1',
      'second wamid.1',
      'third wamid.1',
      'first wamid.2',
      'second wamid.2',
      'third wamid.2',
    ]);
    expect(errors).toHaveLength(4);
    for (const { error, context } of errors) {
      expect(error).toBe(boom);
      expect(context.phase).toBe('handler');
      expect(context.event?.name).toBe('message.text');
    }
    expect(errors.map(({ context }) => context.event?.key)).toEqual([
      'message:wamid.1',
      'message:wamid.1',
      'message:wamid.2',
      'message:wamid.2',
    ]);
  });

  it.each<[string, () => unknown]>([
    [
      'throws',
      () => {
        throw new Error('onError failed');
      },
    ],
    ['rejects', () => Promise.reject(new Error('onError failed'))],
  ])('ignores an onError that %s', async (_name, onError) => {
    const router = new WebhookRouter({
      appSecret: SECRET,
      verifyToken: TOKEN,
      onError: onError as () => void,
    });
    const calls: string[] = [];
    router.on('message.text', (event) => {
      calls.push(event.messageId);
      throw new Error('handler failed');
    });
    expect((await router.handle(post(TWO))).status).toBe(200);
    expect((await router.handle(post('not json'))).status).toBe(200);
    expect((await router.handle(post(TWO, { signature: null }))).status).toBe(401);
    expect(calls).toEqual(['wamid.1', 'wamid.2']);
  });

  it('answers 200 and reports a parse problem for a body that is not UTF-8', async () => {
    const { router, errors, seen } = setup();
    const response = await router.handle(post(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])));
    expect(response.status).toBe(200);
    expect(seen).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.context).toEqual({ phase: 'parse' });
    expect(String(errors[0]?.error)).toMatch(/not valid UTF-8/);
  });

  it('answers 200 and reports a parse problem for a body that is not JSON, without quoting it', async () => {
    const { router, errors, seen } = setup();
    const response = await router.handle(post('{"secret-marker": tru'));
    expect(response.status).toBe(200);
    expect(seen).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.context).toEqual({ phase: 'parse' });
    expect(String(errors[0]?.error)).toMatch(/not valid JSON/);
    expect(String(errors[0]?.error)).not.toContain('secret-marker');
    expect(Object.hasOwn(errors[0]?.error as object, 'cause')).toBe(false);
  });

  it('answers 200 for JSON that is not a webhook body, and reports why', async () => {
    const { router, errors } = setup();
    expect(await router.handle(post([1, 2]))).toMatchObject({ status: 200 });
    expect(errors[0]?.context.phase).toBe('parse');
    expect(errors[0]?.context.issues).toEqual([{ path: [], message: expect.any(String) }]);
  });

  it('dispatches the valid events of a payload with one invalid item and reports that item once', async () => {
    const { router, errors, seen } = setup();
    const { id: _dropped, ...withoutId } = text('wamid.2');
    const payload = envelope([
      messages({ messages: [text('wamid.1'), withoutId], statuses: [status('wamid.out', 'read')] }),
    ]);
    const response = await router.handle(post(payload));
    expect(response.status).toBe(200);
    expect(seen.map((event) => event.name)).toEqual(['message.text', 'status.read']);
    expect(errors).toHaveLength(1);
    const [{ error, context }] = errors as [(typeof errors)[number]];
    expect(context.phase).toBe('parse');
    expect(context.issues).toEqual([
      {
        path: ['entry', 0, 'changes', 0, 'value', 'messages', 1, 'id'],
        message: expect.any(String),
      },
    ]);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues).toBe(context.issues);
    expect(String(error)).toMatch(/entry\.0\.changes\.0\.value\.messages\.1\.id/);
  });

  it('answers 500 and reports an internal problem when something fails before the signature is checked', async () => {
    const { router, errors } = setup();
    const throwing = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('headers unreadable');
        },
      },
    );
    const response = await router.handle({ ...post(PAYLOAD), headers: throwing });
    expect(response.status).toBe(500);
    expect(errors.map(({ context }) => context.phase)).toEqual(['internal']);
  });

  it('never rejects, even for a request that is not an object', async () => {
    const { router, errors } = setup();
    await expect(router.handle(null as unknown as WebhookRequest)).resolves.toMatchObject({
      status: 500,
    });
    expect(errors.map(({ context }) => context.phase)).toEqual(['internal']);
  });
});

describe('WebhookRouter.handle: the default onError', () => {
  it('logs one line with the phase, the event name and the message, never the key or the content', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN });
    router.on('message.text', () => {
      throw new Error('could not store it');
    });
    await router.handle(
      post(envelope([messages({ messages: [text('wamid.log', 'private words')] })])),
    );
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(log.mock.calls[0]).toHaveLength(1);
    expect(line).toBe('@mynakit/webhooks: handler message.text: could not store it');
    expect(line).not.toContain('wamid.log');
    expect(line).not.toContain('private words');
  });

  it('never logs the phone number a preference key holds', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN });
    router.on('user.preference', () => {
      throw new Error('could not record the opt-out');
    });
    const preference = {
      field: 'user_preferences',
      value: {
        messaging_product: 'whatsapp',
        user_preferences: [
          { wa_id: '15550007777', category: 'marketing_messages', value: 'stop', timestamp: 1 },
        ],
      },
    };
    await router.handle(
      post({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [preference] }] }),
    );
    expect(log.mock.calls.map((call) => call[0])).toEqual([
      '@mynakit/webhooks: handler user.preference: could not record the opt-out',
    ]);
  });

  it('logs a problem without an event, and a thrown value that is not an Error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN });
    router.on('platform.error', () => {
      throw 'plain string';
    });
    await router.handle(post(PAYLOAD, { signature: null }));
    await router.handle(post(envelope([messages({ errors: [{ code: 131000 }] })])));
    expect(log.mock.calls.map((call) => call[0])).toEqual([
      `@mynakit/webhooks: signature: ${new WebhookSignatureError('missing').message}`,
      '@mynakit/webhooks: handler platform.error: plain string',
    ]);
  });
});

describe('WebhookRouter.on', () => {
  it('runs handlers on the name, the group and * in registration order, and not other groups', async () => {
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN, onError: () => {} });
    const calls: string[] = [];
    router.on('*', () => {
      calls.push('*');
    });
    router.on('status', () => {
      calls.push('status');
    });
    router.on('message.text', () => {
      calls.push('message.text');
    });
    router.on('message.image', () => {
      calls.push('message.image');
    });
    router.on('message', () => {
      calls.push('message');
    });
    await router.handle(post(envelope([messages({ messages: [text('wamid.sel')] })])));
    expect(calls).toEqual(['*', 'message.text', 'message']);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['status', { statuses: [status('wamid.s', 'read')] }, 'status.read'],
    ['platform', { errors: [{ code: 131000 }] }, 'platform.error'],
  ])('selects the %s group', async (group, value, name) => {
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN, onError: () => {} });
    const names: string[] = [];
    router.on(group as 'status', (event) => {
      names.push(event.name);
    });
    await router.handle(post(envelope([messages(value)])));
    expect(names).toEqual([name]);
  });

  it('returns a function that removes that registration only', async () => {
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN, onError: () => {} });
    const calls: string[] = [];
    const handler = (event: MessageEvent<'text'>) => {
      calls.push(event.messageId);
    };
    const first = router.on('message.text', handler);
    router.on('message.text', handler);
    first();
    first();
    await router.handle(post(envelope([messages({ messages: [text('wamid.u1')] })])));
    expect(calls).toEqual(['wamid.u1']);
  });

  it('applies a handler registered during a dispatch from the next event on', async () => {
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN, onError: () => {} });
    const calls: string[] = [];
    let added = false;
    router.on('message.text', (event) => {
      calls.push(`a ${event.messageId}`);
      if (added) return;
      added = true;
      router.on('message.text', (next) => {
        calls.push(`late ${next.messageId}`);
      });
    });
    await router.handle(
      post(envelope([messages({ messages: [text('wamid.1'), text('wamid.2')] })])),
    );
    expect(calls).toEqual(['a wamid.1', 'a wamid.2', 'late wamid.2']);
  });

  it('types each handler by its selector', () => {
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN });
    router.on('message.image', (event) => event.mediaId);
    // @ts-expect-error a text message has no media id
    router.on('message.text', (event) => event.mediaId);
    expect(() =>
      // @ts-expect-error not an event name, a group or '*'
      router.on('message.nope', () => {}),
    ).toThrow(MynaError);
    router.on('status', (event) => {
      expectTypeOf(event.errors).toEqualTypeOf<ReadonlyArray<ClassifiedWebhookError>>();
      expectTypeOf(event.name).toEqualTypeOf<
        | 'status.sent'
        | 'status.delivered'
        | 'status.read'
        | 'status.played'
        | 'status.failed'
        | 'status.deleted'
        | 'status.unknown'
      >();
    });
    router.on('*', (event) => {
      expectTypeOf(event).toEqualTypeOf<WebhookEvent>();
    });
    router.on('template.status', (event, { signal }) => {
      expectTypeOf(event.templateId).toEqualTypeOf<string>();
      expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
    });
  });

  it('throws for a handler that is not a function', () => {
    const router = new WebhookRouter({ appSecret: SECRET, verifyToken: TOKEN });
    expect(() => router.on('*', undefined as unknown as () => void)).toThrow(MynaError);
  });
});
