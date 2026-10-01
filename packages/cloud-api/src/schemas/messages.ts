import { z } from 'zod';
import { LIMITS } from './limits.js';

/**
 * A recipient as Meta accepts it: a phone number in international format (with
 * or without the leading `+`) or a WhatsApp id. Meta is the authority on
 * whether the number is reachable, so this checks shape only.
 */
export const RecipientSchema = z
  .string()
  .trim()
  .regex(/^\+?\d{6,20}$/, 'expected a phone number in international format, digits only');

/** Quote an earlier message, shown as a reply bubble. */
export const ReplyContextSchema = z.looseObject({
  message_id: z.string().min(1),
});

const envelope = {
  messaging_product: z.literal('whatsapp'),
  recipient_type: z.literal('individual').optional(),
  to: RecipientSchema,
  context: ReplyContextSchema.optional(),
  /** Free-form tag echoed back in status webhooks for this message. */
  biz_opaque_callback_data: z.string().max(LIMITS.callbackData).optional(),
};

export const TextMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('text'),
  text: z.looseObject({
    body: z.string().min(1).max(LIMITS.textBody),
    preview_url: z.boolean().optional(),
  }),
});

/**
 * Every outbound message type Myna can send, as Meta's wire format. Discriminated
 * on `type`; new types are added here as they are implemented.
 */
export const OutboundMessageSchema = z.discriminatedUnion('type', [TextMessageSchema]);

export type TextMessage = z.input<typeof TextMessageSchema>;
export type OutboundMessage = z.input<typeof OutboundMessageSchema>;

/** Body of a successful `POST /{phone-number-id}/messages`. */
export const SendMessageResponseSchema = z.looseObject({
  messaging_product: z.literal('whatsapp'),
  contacts: z
    .array(
      z.looseObject({
        input: z.string(),
        wa_id: z.string(),
      }),
    )
    .optional(),
  messages: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        /** Present for some message types, e.g. `"accepted"` or `"held_for_quality_assessment"`. */
        message_status: z.string().optional(),
      }),
    )
    .min(1),
});

export type SendMessageResponse = z.output<typeof SendMessageResponseSchema>;
