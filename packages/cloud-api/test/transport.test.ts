import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AuthError,
  GraphTransport,
  MynaError,
  NetworkError,
  PermanentError,
  RateLimitError,
  TransientError,
  UnexpectedResponseError,
} from '../src/index.js';

const OkSchema = z.looseObject({ ok: z.literal(true) });
const TOKEN = 'secret-token-value';

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function metaError(status: number, code: number, headers: Record<string, string> = {}): Response {
  return json(status, { error: { message: `error ${code}`, code, fbtrace_id: 'trace' } }, headers);
}

function transport(fetch: typeof globalThis.fetch, retry = {}) {
  return new GraphTransport({
    accessToken: TOKEN,
    baseUrl: 'https://graph.test/',
    apiVersion: 'v25.0',
    fetch,
    retry: { baseDelayMs: 0, maxDelayMs: 5, ...retry },
  });
}

const post = {
  method: 'POST',
  path: '/1/messages',
  body: { a: 1 },
  schema: OkSchema,
  idempotent: false,
} as const;
const get = { method: 'GET', path: '/1', schema: OkSchema, idempotent: true } as const;

describe('GraphTransport', () => {
  it('sends the token, version and JSON body', async () => {
    const fetch = vi.fn(async () => json(200, { ok: true }));
    await transport(fetch).request({ ...post, query: { fields: 'id', skip: undefined } });

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://graph.test/v25.0/1/messages?fields=id');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"a":1}');
    expect(init.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
    });
  });

  it('requires an access token', () => {
    expect(() => new GraphTransport({ accessToken: '' })).toThrow('accessToken is required');
  });

  it('retries a send that Meta rejected with a retryable error', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(metaError(400, 130429))
      .mockResolvedValueOnce(json(200, { ok: true }));
    await expect(transport(fetch).request(post)).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives up after maxAttempts and throws the last error', async () => {
    const fetch = vi.fn(async () => metaError(500, 131000));
    const error = await transport(fetch, { maxAttempts: 3 })
      .request(post)
      .catch((e) => e);
    expect(error).toBeInstanceOf(TransientError);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not retry errors that are not retryable', async () => {
    const fetch = vi.fn(async () => metaError(401, 190));
    await expect(transport(fetch).request(get)).rejects.toBeInstanceOf(AuthError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry a send after a bare gateway 5xx — Meta may have accepted it', async () => {
    const fetch = vi.fn(async () => new Response('<html>bad gateway</html>', { status: 502 }));
    const error = await transport(fetch)
      .request(post)
      .catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(error.retryable).toBe(false);
    expect(error.httpStatus).toBe(502);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a bare 4xx on a send as an API error and does not retry it', async () => {
    const fetch = vi.fn(async () => new Response('<html>not found</html>', { status: 404 }));
    const error = await transport(fetch)
      .request(post)
      .catch((e) => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error.code).toBe(-1);
    expect(error.httpStatus).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does retry a read after a bare gateway 5xx', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(json(200, { ok: true }));
    await expect(transport(fetch).request(get)).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('surfaces a read that keeps hitting a bare gateway 5xx as TransientError', async () => {
    const fetch = vi.fn(async () => new Response('bad gateway', { status: 502 }));
    const error = await transport(fetch, { maxAttempts: 2 })
      .request(get)
      .catch((e) => e);
    expect(error).toBeInstanceOf(TransientError);
    expect(error.code).toBe(-1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('marks a send that lost its connection as delivery-unknown and does not retry', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const error = await transport(fetch)
      .request(post)
      .catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(error.retryable).toBe(false);
    expect(error.cause).toBeInstanceOf(TypeError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a read that lost its connection', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(json(200, { ok: true }));
    await expect(transport(fetch).request(get)).resolves.toEqual({ ok: true });
  });

  it('honours Retry-After, capped by maxDelayMs', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(metaError(429, 4, { 'retry-after': '2' }))
        .mockResolvedValueOnce(json(200, { ok: true }));
      const t = transport(fetch, { maxDelayMs: 10_000 });
      const pending = t.request(get);
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exposes Retry-After on the error', async () => {
    const fetch = vi.fn(async () => metaError(429, 4, { 'retry-after': '7' }));
    const error = await transport(fetch, { maxAttempts: 1 })
      .request(get)
      .catch((e) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryAfterMs).toBe(7000);
  });

  it('makes exactly one attempt when retry is false', async () => {
    const fetch = vi.fn(async () => metaError(500, 131000));
    const t = new GraphTransport({ accessToken: TOKEN, fetch, retry: false });
    await expect(t.request(get)).rejects.toBeInstanceOf(TransientError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('throws UnexpectedResponseError when a success body is missing required fields', async () => {
    const fetch = vi.fn(async () => json(200, { nope: true }));
    const error = await transport(fetch)
      .request(get)
      .catch((e) => e);
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(error.responseBody).toEqual({ nope: true });
    expect(error.issues.length).toBeGreaterThan(0);
  });

  it('never puts the access token in an error', async () => {
    const fetch = vi.fn(async () => metaError(401, 190));
    const error = await transport(fetch)
      .request(get)
      .catch((e) => e);
    expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain(
      TOKEN,
    );
  });
});

function brokenBody(status = 200): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.error(new TypeError('terminated'));
    },
  });
  return new Response(stream, { status });
}

describe('GraphTransport: reading the response', () => {
  it('marks a send whose response broke off as delivery-unknown and does not retry', async () => {
    const fetch = vi.fn(async () => brokenBody());
    const error = await transport(fetch)
      .request(post)
      .catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a read whose response broke off', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(brokenBody())
      .mockResolvedValueOnce(json(200, { ok: true }));
    await expect(transport(fetch).request(get)).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('GraphTransport: FormData bodies', () => {
  function upload() {
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('type', 'image/png');
    form.set('file', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), 'a.png');
    return {
      form,
      request: {
        method: 'POST',
        path: '/1/media',
        body: form,
        schema: OkSchema,
        idempotent: true,
      } as const,
    };
  }

  /** The multipart body fetch would send for these init options, parsed back. */
  async function sentForm(init: RequestInit): Promise<FormData> {
    return new Request('https://graph.test/', {
      method: 'POST',
      body: init.body ?? null,
    }).formData();
  }

  it('sends the form as given, without JSON encoding or a content type', async () => {
    const fetch = vi.fn(async () => json(200, { ok: true }));
    const { form, request } = upload();
    await transport(fetch).request(request);

    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBe(form);
    expect(init.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
  });

  it('re-sends the same form intact after a dropped connection', async () => {
    const files: number[][] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const file = (await sentForm(init ?? {})).get('file') as File;
      files.push([...new Uint8Array(await file.arrayBuffer())]);
      if (files.length === 1) throw new TypeError('fetch failed');
      return json(200, { ok: true });
    });
    const { form, request } = upload();
    await expect(transport(fetch).request(request)).resolves.toEqual({ ok: true });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body).toBe(form);
    expect(files).toEqual([
      [137, 80, 78, 71],
      [137, 80, 78, 71],
    ]);
  });
});

describe('GraphTransport.getBytes', () => {
  const MEDIA_URL = 'https://lookaside.test/whatsapp_business/attachments/?mid=1&hash=sig-value';

  it('returns the bytes, content type and status, sending the token only in the header', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    );
    const result = await transport(fetch).getBytes(MEDIA_URL);

    expect(result).toEqual({
      bytes: new Uint8Array([1, 2, 3]),
      contentType: 'image/png',
      status: 200,
    });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(MEDIA_URL);
    expect(url).not.toContain(TOKEN);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
  });

  it('maps a 404 with a Meta error body to PermanentError, keeping the URL query out of it', async () => {
    const fetch = vi.fn(async () => metaError(404, 100));
    const error = await transport(fetch)
      .getBytes(MEDIA_URL)
      .catch((e) => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error.code).toBe(100);
    expect(error.httpStatus).toBe(404);
    expect(error.message).not.toContain('sig-value');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a bare gateway 5xx and a dropped connection, like any read', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response(new Uint8Array([9]), { status: 200 }));
    const result = await transport(fetch).getBytes(MEDIA_URL);
    expect(result.bytes).toEqual(new Uint8Array([9]));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('retries when the body breaks off mid-download', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(brokenBody())
      .mockResolvedValueOnce(new Response(new Uint8Array([7]), { status: 200 }));
    const result = await transport(fetch).getBytes(MEDIA_URL);
    expect(result.bytes).toEqual(new Uint8Array([7]));
  });

  it('surfaces a bare 4xx as an API error without retrying', async () => {
    const fetch = vi.fn(async () => new Response('gone', { status: 403 }));
    const error = await transport(fetch)
      .getBytes(MEDIA_URL)
      .catch((e) => e);
    expect(error).toBeInstanceOf(AuthError);
    expect(error.code).toBe(-1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a relative path', '/whatsapp_business/attachments/'],
    ['a non-http scheme', 'file:///etc/hosts'],
    ['text that is not a URL', 'not a url'],
  ])('refuses %s without calling fetch', async (_label, url) => {
    const fetch = vi.fn();
    await expect(transport(fetch).getBytes(url)).rejects.toBeInstanceOf(MynaError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
