import type { WebhookError } from '@mynakit/cloud-api';
import type { BuildInput } from '../types.js';
import { type Builders, envelope, messagesValue } from './context.js';

/** Where Meta's webhook errors point for more on a code. */
const ERROR_CODES_HREF = '/documentation/business-messaging/whatsapp/support/error-codes';

/**
 * Title and `error_data.details` of the codes simulated failures use most,
 * written from Meta's error codes page and its webhook reference examples.
 * Meta's `message` repeats the title.
 */
const KNOWN_ERRORS: ReadonlyMap<number, { readonly title: string; readonly details: string }> =
  new Map([
    [
      130429,
      {
        title: 'Rate limit hit',
        details: 'Cloud API message throughput has been reached.',
      },
    ],
    [
      131000,
      {
        title: 'Something went wrong',
        details: 'Message failed to send due to an unknown error.',
      },
    ],
    [
      131026,
      {
        title: 'Message undeliverable',
        details:
          'Unable to deliver message. The recipient may not be on WhatsApp, may not have accepted the latest terms, or may be using an old version of WhatsApp.',
      },
    ],
    [
      131047,
      {
        title: 'Re-engagement message',
        details:
          'More than 24 hours have passed since the recipient last replied to the sender number.',
      },
    ],
    [
      131049,
      {
        title: 'This message was not delivered to maintain healthy ecosystem engagement.',
        details:
          'In order to maintain a healthy ecosystem engagement, the message failed to be delivered.',
      },
    ],
    [
      131050,
      {
        title: 'Unable to deliver the message',
        details:
          'This recipient has chosen to stop receiving marketing messages on WhatsApp from your business.',
      },
    ],
    [
      131051,
      {
        title: 'Message type unknown',
        details: 'Message type is currently not supported.',
      },
    ],
    [
      131053,
      {
        title: 'Media upload error',
        details: 'Unable to upload the media used in the message.',
      },
    ],
  ]);

/** Fields of an error a builder or a status step can set. */
export type ErrorFields = Pick<
  BuildInput['status.failed'],
  'code' | 'title' | 'message' | 'details'
>;

/**
 * An error object in Meta's webhook shape. `title`, `message` and
 * `error_data.details` default to Meta's text for known codes, and to a generic
 * text that names the code otherwise.
 */
export function webhookError(input: ErrorFields, defaultCode: number): WebhookError {
  const code = input.code ?? defaultCode;
  const known = KNOWN_ERRORS.get(code);
  const title = input.title ?? known?.title ?? `Error ${code}`;
  return {
    code,
    title,
    message: input.message ?? title,
    error_data: {
      details: input.details ?? known?.details ?? 'See the error codes reference for this code.',
    },
    href: ERROR_CODES_HREF,
  };
}

/** `platform.error`: one system, app or account error in `value.errors` (default 130429). */
export const errorBuilders: Builders<'platform.error'> = {
  'platform.error': (context, input) =>
    envelope(
      context,
      'messages',
      messagesValue(context, { errors: [webhookError(input, 130429)] }),
    ),
};
