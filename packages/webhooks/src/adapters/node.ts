import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebhookRouter } from '../router/router.js';

/**
 * A `node:http` request listener for the router. It reads the body as raw bytes
 * up to the router's cap and stops reading past it. It also serves Express:
 * when `express.raw()` has already read the body into a `Buffer`, that buffer is
 * verified; a body some other middleware parsed into an object or a string is
 * refused, because its bytes are gone.
 */
export function toNodeListener(
  _router: WebhookRouter,
): (req: IncomingMessage & { body?: unknown }, res: ServerResponse) => void {
  throw new Error('not implemented');
}
