/**
 * Audiences over arrays and iterables. Neither checks the recipients: the
 * runner validates each one as it reads it, records one that fails
 * `CampaignRecipientSchema` as `skipped` (`invalid_recipient`) and goes on, so
 * one bad entry never stops a run. A recipient without a `key` is keyed by the
 * digits of its `to`, or by its `recipient`, whole.
 */
import { MynaError } from '@mynakit/cloud-api';
import type { Audience, CampaignRecipient } from './types.js';

/**
 * An audience over an array, read from the start on every pass. The array is
 * read as it is at each pass, not copied.
 *
 * ```ts
 * const audience = audienceFromArray([{ to: '15551234567', key: 'contact-1' }]);
 * ```
 */
export function audienceFromArray(recipients: ReadonlyArray<CampaignRecipient>): Audience {
  return {
    count: () => recipients.length,
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < recipients.length; i += 1) yield recipients[i] as CampaignRecipient;
    },
  };
}

/**
 * An audience over an iterable or async iterable, with its count given
 * separately, as a number or a function (called once per start and per pass).
 *
 * Every pass reads the audience from the start, so pass a function that returns
 * a fresh iterable, such as an async generator function. An iterable that is
 * its own iterator (a generator object) can be read only once: a second pass
 * fails, and the run halts (`audience_failed`) rather than skip everyone.
 *
 * ```ts
 * const audience = audienceFromIterable(
 *   async function* () {
 *     for await (const row of db.contacts('spring-sale')) yield { to: row.phone, key: row.id };
 *   },
 *   { count: () => db.countContacts('spring-sale') },
 * );
 * ```
 *
 * @throws {RangeError} when `count` is a number that is not a whole number, 0 or more.
 */
export function audienceFromIterable(
  source:
    | AsyncIterable<CampaignRecipient>
    | Iterable<CampaignRecipient>
    | (() => AsyncIterable<CampaignRecipient> | Iterable<CampaignRecipient>),
  options: {
    /** How many recipients the source yields, or a function that tells. */
    readonly count: number | (() => number | Promise<number>);
  },
): Audience {
  const { count } = options;
  if (typeof count === 'number' && !(Number.isSafeInteger(count) && count >= 0)) {
    throw new RangeError(`count must be a whole number, 0 or more; got ${count}`);
  }
  let readOnce = false;
  return {
    count: () => (typeof count === 'function' ? count() : count),
    [Symbol.asyncIterator]() {
      const iterable = typeof source === 'function' ? source() : source;
      const iterator = iteratorOf(iterable);
      if (typeof source !== 'function' && (iterator as unknown) === iterable) {
        if (readOnce) {
          throw new MynaError(
            'This audience was read before and its source cannot start over; pass a function that returns a fresh iterable',
            { retryable: false },
          );
        }
        readOnce = true;
      }
      return toAsync(iterator);
    },
  };
}

function iteratorOf(
  iterable: AsyncIterable<CampaignRecipient> | Iterable<CampaignRecipient>,
): AsyncIterator<CampaignRecipient> | Iterator<CampaignRecipient> {
  if (Symbol.asyncIterator in iterable) return iterable[Symbol.asyncIterator]();
  return iterable[Symbol.iterator]();
}

function toAsync(
  iterator: AsyncIterator<CampaignRecipient> | Iterator<CampaignRecipient>,
): AsyncIterator<CampaignRecipient> {
  return {
    next: async () => iterator.next(),
    return: async (value?: unknown) =>
      (await iterator.return?.(value)) ?? { done: true, value: undefined },
  };
}
