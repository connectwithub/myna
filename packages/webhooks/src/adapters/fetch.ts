import { MynaError } from '@mynakit/cloud-api';
import { refusal, reportAdapterError, type WebhookRouter } from '../router/router.js';
import type { WebhookResponse } from '../router/types.js';

/**
 * A fetch handler for the router, `Request` in and `Response` out, for Next.js
 * route handlers, Hono, Bun and Deno. It refuses a body over the router's cap
 * without reading it all.
 *
 * - A `content-length` over `router.maxBodyBytes` gets 413 and the body is not
 *   read at all. A streamed body that grows past the cap gets 413 as soon as it
 *   does, and the rest of the stream is cancelled.
 * - A `Request` whose body was already read gets 500 and an `onError` call with
 *   phase `adapter`.
 * - A body stream that fails while it is read gets 400 and an `onError` call
 *   with phase `adapter`.
 */
export function toFetchHandler(router: WebhookRouter): (request: Request) => Promise<Response> {
  return async (request) => {
    let response: WebhookResponse;
    try {
      response = await answer(router, request);
    } catch (error) {
      reportAdapterError(router, error);
      response = refusal(500);
    }
    return new Response(response.body === '' ? null : response.body, {
      status: response.status,
      headers: response.headers,
    });
  };
}

async function answer(router: WebhookRouter, request: Request): Promise<WebhookResponse> {
  const method = request.method.toUpperCase();
  const base = { method, url: request.url, headers: request.headers };
  if (method !== 'POST') return router.handle(base);
  // A body that is gone reaches the router as no body; it refuses it and
  // reports the raw-body requirement.
  if (request.bodyUsed) return router.handle(base);

  const declared = contentLength(request.headers.get('content-length'));
  if (declared !== undefined && declared > router.maxBodyBytes) return refusal(413);
  let bytes: Uint8Array | undefined;
  try {
    bytes = await readBody(request.body, router.maxBodyBytes);
  } catch (error) {
    reportAdapterError(router, error);
    return refusal(400);
  }
  if (bytes === undefined) return refusal(413);
  return router.handle({ ...base, rawBody: bytes });
}

function contentLength(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

/**
 * Read a body stream up to `limit` bytes. Resolves the bytes, or `undefined` as
 * soon as the body grows past the limit, after cancelling the rest of the stream.
 */
async function readBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array | undefined> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch (error) {
    throw new MynaError('The request body could not be read', { retryable: false, cause: error });
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
