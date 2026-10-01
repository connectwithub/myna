import { constantTimeEqual } from '../signature.js';
import type { WebhookResponse } from './types.js';

/** The longest `hub.challenge` the router echoes. Meta sends a short number. */
const MAX_CHALLENGE_LENGTH = 256;

/** Headers of every plain-text answer: the challenge, and the short reasons of refusals. */
export function textHeaders(): Record<string, string> {
  return {
    'content-type': 'text/plain; charset=utf-8',
    'x-content-type-options': 'nosniff',
  };
}

/**
 * Answer Meta's verification GET: echo `hub.challenge` when `hub.mode` is
 * `subscribe` and `hub.verify_token` matches, compared in constant time.
 *
 * - A wrong or missing mode or token gives 403, checked before the challenge.
 * - A missing or empty challenge, or one longer than 256 characters, gives 400.
 * - Each parameter must appear once; a repeated one counts as wrong (403) or,
 *   for the challenge, as missing (400).
 */
export function answerHandshake(query: URLSearchParams, verifyToken: string): WebhookResponse {
  const mode = single(query, 'hub.mode');
  const token = single(query, 'hub.verify_token');
  // The token comparison runs even when the mode is wrong, so the answer's timing
  // depends on neither.
  const tokenMatches = token !== undefined && constantTimeEqual(token, verifyToken);
  if (mode !== 'subscribe' || !tokenMatches) {
    return { status: 403, headers: textHeaders(), body: 'Forbidden' };
  }
  const challenge = single(query, 'hub.challenge');
  if (challenge === undefined || challenge === '' || challenge.length > MAX_CHALLENGE_LENGTH) {
    return { status: 400, headers: textHeaders(), body: 'Bad Request' };
  }
  return { status: 200, headers: textHeaders(), body: challenge };
}

/** The value of a parameter that appears exactly once, else `undefined`. */
function single(query: URLSearchParams, name: string): string | undefined {
  const values = query.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}
