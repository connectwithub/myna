import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AuthError,
  GraphTransport,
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
