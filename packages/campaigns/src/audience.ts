import { notImplemented } from './internal/not-implemented.js';
import type { Audience, CampaignRecipient } from './types.js';

/** An audience over an array, read from the start on every pass. */
export function audienceFromArray(recipients: ReadonlyArray<CampaignRecipient>): Audience {
  void recipients;
  return notImplemented('audienceFromArray');
}

/**
 * An audience over an iterable or async iterable, with its count given
 * separately. Pass a function that returns a fresh iterable (an async generator
 * function, say), so every pass reads from the start.
 */
export function audienceFromIterable(
  source:
    | AsyncIterable<CampaignRecipient>
    | Iterable<CampaignRecipient>
    | (() => AsyncIterable<CampaignRecipient> | Iterable<CampaignRecipient>),
  count: number | (() => number | Promise<number>),
): Audience {
  void source;
  void count;
  return notImplemented('audienceFromIterable');
}
