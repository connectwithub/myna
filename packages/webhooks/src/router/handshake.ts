import type { WebhookResponse } from './types.js';

/**
 * Answer Meta's verification GET: echo `hub.challenge` when `hub.mode` is
 * `subscribe` and `hub.verify_token` matches, compared in constant time.
 */
export function answerHandshake(_query: URLSearchParams, _verifyToken: string): WebhookResponse {
  throw new Error('not implemented');
}
