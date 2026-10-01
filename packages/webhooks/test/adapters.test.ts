import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeSignature,
  toFetchHandler,
  toNodeListener,
  WEBHOOK_DEFAULTS,
  type WebhookErrorContext,
  type WebhookEvent,
  WebhookRouter,
  type WebhookRouterOptions,
} from '../src/index.js';

const SECRET = 'test-app-secret';
const TOKEN = 'test-verify-token';
const USER = '15550001111';
const CHUNK = 64 * 1024;
const FIVE_MIB = 5 * 1024 * 1024;
const HANDSHAKE = `hub.mode=subscribe&hub.verify_token=${TOKEN}&hub.challenge=1158201444`;

const PAYLOAD = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '200000000000001',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '15550000000', phone_number_id: '100000000000001' },
            messages: [
              {
                from: USER,
                id: 'wamid.in1',
                timestamp: '1790000000',
                type: 'text',
                text: { body: 'Hi' },
              },
            ],
          },
        },
      ],
    },
  ],
};
const BODY = Buffer.from(JSON.stringify(PAYLOAD));
const SIGNATURE = computeSignature(BODY, SECRET);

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

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

/** A `node:http` server on 127.0.0.1 with an ephemeral port. */
async function listen(
  handler: (req: IncomingMessage & { body?: unknown }, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Read a request to the end, as a body parser would. */
async function consume(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * POST `total` bytes in chunks, honouring back-pressure, and stop sending once
 * the response arrives. Resolves the status of that response.
 */
function streamPost(url: string, total: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    let answered = false;
    let sent = 0;
    const req = httpRequest(url, { method: 'POST', headers }, (res) => {
      answered = true;
      resolve(res.statusCode ?? 0);
      res.resume();
      req.destroy();
    });
    req.on('error', (error) => {
      if (!answered) reject(error);
    });
    const pump = (): void => {
      while (!answered && sent < total) {
        const size = Math.min(CHUNK, total - sent);
        sent += size;
        if (!req.write(Buffer.alloc(size, 0x20))) {
          req.once('drain', pump);
          return;
        }
      }
      if (!answered) req.end();
    };
    pump();
  });
}

/** A request stream that produces `total` bytes in chunks, on demand. */
function source(total: number) {
  const state = { produced: 0, delivered: 0 };
  const stream = new Readable({
    read() {
      if (state.produced >= total) {
        this.push(null);
        return;
      }
      const size = Math.min(CHUNK, total - state.produced);
      state.produced += size;
      this.push(Buffer.alloc(size, 0x20));
    },
  });
  stream.on('data', (chunk: Buffer) => {
    state.delivered += chunk.byteLength;
  });
  stream.pause();
  return { stream, state };
}

/** A response object that records what the listener writes. */
function recorder() {
  let finish: (value: { status: number; headers: Record<string, string>; body: string }) => void;
  const done = new Promise<{ status: number; headers: Record<string, string>; body: string }>(
    (resolve) => {
      finish = resolve;
    },
  );
  const res = {
    headersSent: false,
    writableEnded: false,
    status: 0,
    headers: {} as Record<string, string>,
    writeHead(status: number, headers: Record<string, string>) {
      res.status = status;
      res.headers = headers;
      res.headersSent = true;
      return res;
    },
    end(body: string) {
      res.writableEnded = true;
      finish({ status: res.status, headers: res.headers, body });
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, done };
}

function fakeRequest(stream: Readable, headers: Record<string, string> = {}) {
  return Object.assign(stream, {
    method: 'POST',
    url: '/webhooks',
    headers: { 'x-hub-signature-256': SIGNATURE, ...headers },
  }) as unknown as IncomingMessage;
}

describe('toNodeListener', () => {
  it('answers the handshake over HTTP', async () => {
    const { router } = setup();
    const url = await listen(toNodeListener(router));
    const response = await fetch(`${url}/webhooks?${HANDSHAKE}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe('1158201444');

    const refused = await fetch(`${url}/webhooks?${HANDSHAKE.replace(TOKEN, 'wrong')}`);
    expect(refused.status).toBe(403);
  });

  it('verifies a signed POST over the bytes it reads and dispatches it once', async () => {
    const { router, seen, errors } = setup();
    const url = await listen(toNodeListener(router));
    const response = await fetch(`${url}/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': SIGNATURE },
      body: BODY,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(seen.map((event) => event.name)).toEqual(['message.text']);
    expect(errors).toEqual([]);
  });

  it('answers 401 to a POST signed with another secret', async () => {
    const { router, seen, errors } = setup();
    const url = await listen(toNodeListener(router));
    const response = await fetch(`${url}/webhooks`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': computeSignature(BODY, 'other') },
      body: BODY,
    });
    expect(response.status).toBe(401);
    expect(seen).toEqual([]);
    expect(errors.map(({ context }) => context.phase)).toEqual(['signature']);
  });

  it('answers other methods with 405 and allow: GET, POST', async () => {
    const { router } = setup();
    const url = await listen(toNodeListener(router));
    const response = await fetch(`${url}/webhooks`, { method: 'PUT', body: 'x' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST');
  });

  it('answers 413 to a 5 MiB streamed body and stops reading past the cap plus one chunk', async () => {
    const { router, seen, errors } = setup();
    const listener = toNodeListener(router);
    let received = 0;
    const url = await listen((req, res) => {
      req.on('data', (chunk: Buffer) => {
        received += chunk.byteLength;
      });
      listener(req, res);
    });
    const status = await streamPost(`${url}/webhooks`, FIVE_MIB, {
      'x-hub-signature-256': SIGNATURE,
    });
    expect(status).toBe(413);
    expect(received).toBeGreaterThan(WEBHOOK_DEFAULTS.maxBodyBytes);
    expect(received).toBeLessThanOrEqual(WEBHOOK_DEFAULTS.maxBodyBytes + CHUNK);
    expect(seen).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('answers 413 to a content-length over the cap without reading the body', async () => {
    const { router } = setup();
    const listener = toNodeListener(router);
    let received = 0;
    const url = await listen((req, res) => {
      req.on('data', (chunk: Buffer) => {
        received += chunk.byteLength;
      });
      listener(req, res);
    });
    const status = await streamPost(`${url}/webhooks`, FIVE_MIB, {
      'content-length': String(FIVE_MIB),
      'x-hub-signature-256': SIGNATURE,
    });
    expect(status).toBe(413);
    expect(received).toBeLessThan(WEBHOOK_DEFAULTS.maxBodyBytes);
  });

  it('holds at most the cap plus one chunk of a body that keeps coming', async () => {
    const { router } = setup({ maxBodyBytes: 4 * CHUNK });
    const { stream, state } = source(FIVE_MIB);
    const { res, done } = recorder();
    toNodeListener(router)(fakeRequest(stream), res);
    const answer = await done;
    expect(answer.status).toBe(413);
    expect(answer.headers.connection).toBe('close');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.delivered).toBe(5 * CHUNK);
    expect(state.produced).toBeLessThan(FIVE_MIB);
    expect(stream.readableFlowing).toBe(false);
  });

  it('verifies a body that express.raw() has already read into a Buffer', async () => {
    const { router, seen } = setup();
    const listener = toNodeListener(router);
    const url = await listen(async (req, res) => {
      req.body = await consume(req);
      listener(req, res);
    });
    const ok = await fetch(`${url}/webhooks`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': SIGNATURE },
      body: BODY,
    });
    const forged = await fetch(`${url}/webhooks`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': computeSignature(BODY, 'other') },
      body: BODY,
    });
    expect([ok.status, forged.status]).toEqual([200, 401]);
    expect(seen.map((event) => event.name)).toEqual(['message.text']);
  });

  it.each<[string, (bytes: Buffer) => unknown]>([
    ['a parsed object', (bytes) => JSON.parse(bytes.toString('utf8'))],
    ['a string', (bytes) => bytes.toString('utf8')],
  ])(
    'answers 500 to a body another parser turned into %s, and reports why',
    async (_name, parse) => {
      const { router, seen, errors } = setup();
      const listener = toNodeListener(router);
      const url = await listen(async (req, res) => {
        req.body = parse(await consume(req));
        listener(req, res);
      });
      const response = await fetch(`${url}/webhooks`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': SIGNATURE },
        body: BODY,
      });
      expect(response.status).toBe(500);
      expect(seen).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.context).toEqual({ phase: 'adapter' });
      expect(String(errors[0]?.error)).toMatch(/raw bytes/);
      expect(String(errors[0]?.error)).toMatch(/express\.raw/);
    },
  );

  it('reads the stream when a parser left a placeholder body without reading it', async () => {
    const { router, seen } = setup();
    const listener = toNodeListener(router);
    const url = await listen((req, res) => {
      req.body = {};
      listener(req, res);
    });
    const response = await fetch(`${url}/webhooks`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': SIGNATURE },
      body: BODY,
    });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('answers 400 and reports the problem when the body cannot be read', async () => {
    const { router, errors, seen } = setup();
    const stream = new Readable({ read() {} });
    const { res, done } = recorder();
    toNodeListener(router)(fakeRequest(stream), res);
    stream.push(BODY.subarray(0, 10));
    stream.destroy(new Error('connection reset'));
    const answer = await done;
    expect(answer.status).toBe(400);
    expect(seen).toEqual([]);
    expect(errors.map(({ context }) => context.phase)).toEqual(['adapter']);
  });

  it('answers 400 for a request that closed before its body arrived', async () => {
    const { router, errors } = setup();
    const stream = new Readable({ read() {} });
    stream.destroy();
    const { res, done } = recorder();
    toNodeListener(router)(fakeRequest(stream), res);
    expect((await done).status).toBe(400);
    expect(errors.map(({ context }) => context.phase)).toEqual(['adapter']);
  });
});

describe('toFetchHandler', () => {
  const url = 'https://example.test/api/webhooks';

  /** A body stream of `total` bytes that counts what was pulled and whether it was cancelled. */
  function body(total: number) {
    const state = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.pulled >= total) {
          controller.close();
          return;
        }
        const size = Math.min(CHUNK, total - state.pulled);
        state.pulled += size;
        controller.enqueue(new Uint8Array(size).fill(0x20));
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { stream, state };
  }

  it('answers the handshake with the challenge as plain text', async () => {
    const { router } = setup();
    const response = await toFetchHandler(router)(new Request(`${url}?${HANDSHAKE}`));
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe('1158201444');
    const refused = await toFetchHandler(router)(new Request(`${url}?hub.mode=subscribe`));
    expect(refused.status).toBe(403);
  });

  it('verifies a signed POST and answers an empty 200', async () => {
    const { router, seen } = setup();
    const response = await toFetchHandler(router)(
      new Request(url, {
        method: 'POST',
        headers: { 'x-hub-signature-256': SIGNATURE },
        body: BODY,
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(seen.map((event) => event.name)).toEqual(['message.text']);
  });

  it('answers 401 with the router status, headers and body to a bad signature', async () => {
    const { router, seen } = setup();
    const response = await toFetchHandler(router)(new Request(url, { method: 'POST', body: BODY }));
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await response.text()).toBe('Unauthorized');
    expect(seen).toEqual([]);
  });

  it('answers other methods with 405 and allow: GET, POST', async () => {
    const { router } = setup();
    const response = await toFetchHandler(router)(new Request(url, { method: 'DELETE' }));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST');
  });

  it('answers 413 to a content-length over the cap without reading the body', async () => {
    const { router } = setup();
    const { stream, state } = body(FIVE_MIB);
    const request = new Request(url, {
      method: 'POST',
      headers: { 'content-length': String(FIVE_MIB), 'x-hub-signature-256': SIGNATURE },
      body: stream,
      duplex: 'half',
    });
    const response = await toFetchHandler(router)(request);
    expect(response.status).toBe(413);
    expect(request.bodyUsed).toBe(false);
    expect(state.pulled).toBeLessThanOrEqual(CHUNK);
  });

  it('answers 413 to a streamed body over the cap and cancels the rest of it', async () => {
    const { router, seen } = setup();
    const { stream, state } = body(FIVE_MIB);
    const request = new Request(url, {
      method: 'POST',
      headers: { 'x-hub-signature-256': SIGNATURE },
      body: stream,
      duplex: 'half',
    });
    const response = await toFetchHandler(router)(request);
    expect(response.status).toBe(413);
    expect(state.pulled).toBeLessThanOrEqual(WEBHOOK_DEFAULTS.maxBodyBytes + 2 * CHUNK);
    expect(state.cancelled).toBe(true);
    expect(seen).toEqual([]);
  });

  it('processes a streamed body of exactly the cap', async () => {
    const { router, errors } = setup({ maxBodyBytes: 4 * CHUNK });
    const { stream } = body(4 * CHUNK);
    const response = await toFetchHandler(router)(
      new Request(url, { method: 'POST', body: stream, duplex: 'half' }),
    );
    // Read in full and checked: no signature, so 401 rather than 413.
    expect(response.status).toBe(401);
    expect(errors.map(({ context }) => context.phase)).toEqual(['signature']);
  });

  it('answers 500 and reports the raw-body requirement for a body that was already read', async () => {
    const { router, errors, seen } = setup();
    const request = new Request(url, {
      method: 'POST',
      headers: { 'x-hub-signature-256': SIGNATURE },
      body: BODY,
    });
    await request.json();
    const response = await toFetchHandler(router)(request);
    expect(response.status).toBe(500);
    expect(seen).toEqual([]);
    expect(errors.map(({ context }) => context.phase)).toEqual(['adapter']);
    expect(String(errors[0]?.error)).toMatch(/raw bytes/);
  });

  it('answers 400 and reports the problem when the body stream fails', async () => {
    const { router, errors } = setup();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new Uint8Array(10));
        else controller.error(new Error('connection reset'));
      },
    });
    const response = await toFetchHandler(router)(
      new Request(url, { method: 'POST', body: stream, duplex: 'half' }),
    );
    expect(response.status).toBe(400);
    expect(errors.map(({ context }) => context.phase)).toEqual(['adapter']);
  });
});
