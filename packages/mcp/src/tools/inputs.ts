import { LIMITS } from '@mynakit/cloud-api';
import * as z from 'zod';

/**
 * The recipient fields every send tool takes: `to`, `replyTo` and `callbackData`.
 * Spread them into a tool's input schema; `send_reaction` leaves out `replyTo`.
 */
export const recipientFields = {
  to: z
    .string()
    .min(1)
    .describe(
      'Recipient phone number in international format: digits with an optional leading +, e.g. 15551234567. When the server has an allow list, the number must be on it.',
    ),
  replyTo: z
    .string()
    .min(1)
    .optional()
    .describe('Id (wamid.…) of a message you received, to quote it: the reply shows above it.'),
  callbackData: z
    .string()
    .max(LIMITS.callbackData)
    .optional()
    .describe(
      `Your own string, echoed back in this message's status webhooks; at most ${LIMITS.callbackData} characters.`,
    ),
} as const;

/** The recipient fields as a tool receives them, after the schema's checks. */
export interface RecipientInput {
  /** The recipient. */
  readonly to: string;
  /** The message to quote. */
  readonly replyTo?: string | undefined;
  /** Echoed in status webhooks. */
  readonly callbackData?: string | undefined;
}

/**
 * The recipient fields as cloud-api's `SendInputBase`, leaving out what was not
 * given. The return type is inferred, not declared, so a mapper's type test can
 * see every key it produces.
 */
export function toSendBase(input: RecipientInput) {
  return {
    to: input.to,
    ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
    ...(input.callbackData === undefined ? {} : { callbackData: input.callbackData }),
  };
}
