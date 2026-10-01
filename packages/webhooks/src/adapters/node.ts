import type { IncomingMessage, ServerResponse } from 'node:http';
import { MynaError } from '@mynakit/cloud-api';
import { refusal, reportAdapterError, type WebhookRouter } from '../router/router.js';
import type { WebhookResponse } from '../router/types.js';

/**
 * A `node:http` request listener for the router. It reads the body as raw bytes
 * up to the router's cap and stops reading past it. It also serves Express:
 * when `express.raw()` has already read the body into a `Buffer`, that buffer is
 * verified; a body some other middleware parsed into an object or a string is
 * refused, because its bytes are gone.
 *
 * - A `content-length` over `router.maxBodyBytes` gets 413 before any byte is
 *   read. A body that grows past the cap while streaming gets 413 as soon as it
 *   does; the listener stops reading and closes the connection.
 * - A body that is not bytes, when the stream was already read, gets 500 and an
 *   `onError` call with phase `adapter` that names the raw-body requirement.
 * - A request that fails or is aborted while its body is read gets 400 and an
 *   `onError` call with phase `adapter`.
 */
export function toNodeListener(
  router: WebhookRouter,
): (req: IncomingMessage & { body?: unknown }, res: ServerResponse) => void {
  return (req, res) => {
    void serve(router, req, res);
  };
}

async function serve(
  router: WebhookRouter,
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  let response: WebhookResponse;
  try {
    response = await answer(router, req);
  } catch (error) {
    reportAdapterError(router, error);
    response = refusal(500);
  }
  try {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(response.status, response.headers);
    res.end(response.body);
  } catch (error) {
    reportAdapterError(router, error);
  }
}

async function answer(
  router: WebhookRouter,
  req: IncomingMessage & { body?: unknown },
): Promise<WebhookResponse> {
  const method = (req.method ?? '').toUpperCase();
  const request = { method, url: req.url ?? '/', headers: req.headers };
  if (method !== 'POST') return router.handle(request);

  const { body } = req;
  if (body instanceof Uint8Array) return router.handle({ ...request, rawBody: body });
  if (req.readableEnded || req.readableDidRead) {
    // Something else consumed the stream. Whatever it left in `body` cannot be
    // verified; the router refuses it and reports the raw-body requirement.
    return router.handle({ ...request, rawBody: body as Uint8Array });
  }

  const declared = contentLength(req.headers['content-length']);
  if (declared !== undefined && declared > router.maxBodyBytes) return closing(refusal(413));
  let bytes: Uint8Array | undefined;
  try {
    bytes = await readBody(req, router.maxBodyBytes);
  } catch (error) {
    reportAdapterError(router, error);
    return closing(refusal(400));
  }
  if (bytes === undefined) return closing(refusal(413));
  return router.handle({ ...request, rawBody: bytes });
}

/** A 413 or 400 sent before the body was read to the end: the connection cannot be reused. */
function closing(response: WebhookResponse): WebhookResponse {
  return { ...response, headers: { ...response.headers, connection: 'close' } };
}

function contentLength(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

/**
 * Read the request body up to `limit` bytes. Resolves the bytes, or `undefined`
 * as soon as the body grows past the limit: the chunks read so far are dropped
 * and the stream is paused, so at most the limit plus one chunk is held.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array | undefined> {
  return new Promise((resolve, reject) => {
    if (req.destroyed) {
      reject(
        new MynaError('The request was closed before its body was read', { retryable: false }),
      );
      return;
    }
    let chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer | string): void => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += bytes.byteLength;
      if (size > limit) {
        stop();
        chunks = [];
        req.pause();
        resolve(undefined);
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = (): void => {
      stop();
      resolve(Buffer.concat(chunks, size));
    };
    const onError = (error: Error): void => {
      stop();
      reject(
        new MynaError('The request body could not be read', { retryable: false, cause: error }),
      );
    };
    const onClose = (): void => {
      stop();
      reject(
        new MynaError('The request was closed before its body was read', { retryable: false }),
      );
    };
    const stop = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
    req.resume();
  });
}
