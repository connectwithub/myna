import type { WebhookRouter } from '../router/router.js';

/**
 * A fetch handler for the router, `Request` in and `Response` out, for Next.js
 * route handlers, Hono, Bun and Deno. It refuses a body over the router's cap
 * without reading it all.
 */
export function toFetchHandler(_router: WebhookRouter): (request: Request) => Promise<Response> {
  throw new Error('not implemented');
}
