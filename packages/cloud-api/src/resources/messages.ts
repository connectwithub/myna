import type { z } from 'zod';
import { UnexpectedResponseError, ValidationError } from '../errors/errors.js';
import {
  type OutboundMessage,
  OutboundMessageSchema,
  type SendMessageResponse,
  SendMessageResponseSchema,
} from '../schemas/messages.js';
import type { GraphTransport } from '../transport/transport.js';

/** What a successful send returns. */
export interface SentMessage {
  /** Meta's message id (`wamid.…`). Status webhooks for this message carry it. */
  id: string;
  /** The recipient's WhatsApp id as Meta resolved it, when Meta reports one. */
  waId: string | undefined;
  /** Meta's acceptance state for message types that report one. */
  messageStatus: string | undefined;
  /** The response body as Meta sent it. */
  response: SendMessageResponse;
}

export interface SendTextInput {
  /** Recipient phone number in international format. */
  to: string;
  body: string;
  /** Render a preview for the first URL in the body. Default false. */
  previewUrl?: boolean | undefined;
  /** Message id to quote as a reply. */
  replyTo?: string | undefined;
  /** Echoed back in status webhooks for this message. */
  callbackData?: string | undefined;
}

export class MessagesApi {
  readonly #transport: GraphTransport;
  readonly #phoneNumberId: string;

  constructor(transport: GraphTransport, phoneNumberId: string) {
    this.#transport = transport;
    this.#phoneNumberId = phoneNumberId;
  }

  /**
   * Send any outbound message in Meta's wire format. The payload is validated
   * before anything goes over the network.
   *
   * Not retried on network failure: Meta has no idempotency key for sends, so a
   * dropped connection may or may not have delivered. See `NetworkError.deliveryUnknown`.
   */
  async send(message: OutboundMessage): Promise<SentMessage> {
    const payload = parseOrThrow(OutboundMessageSchema, message, 'Invalid outbound message');
    const response = await this.#transport.request({
      method: 'POST',
      path: `/${encodeURIComponent(this.#phoneNumberId)}/messages`,
      body: payload,
      schema: SendMessageResponseSchema,
      idempotent: false,
    });
    const first = response.messages[0];
    if (!first) {
      // Unreachable: the schema requires one entry. Kept so the types stay honest.
      throw new UnexpectedResponseError('Send response had no message id', {
        httpStatus: 200,
        responseBody: response,
      });
    }
    return {
      id: first.id,
      waId: response.contacts?.[0]?.wa_id,
      messageStatus: first.message_status,
      response,
    };
  }

  /** Send a plain text message. Only allowed inside the 24-hour customer service window. */
  sendText(input: SendTextInput): Promise<SentMessage> {
    return this.send({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to,
      type: 'text',
      text: {
        body: input.body,
        ...(input.previewUrl === undefined ? {} : { preview_url: input.previewUrl }),
      },
      ...(input.replyTo === undefined ? {} : { context: { message_id: input.replyTo } }),
      ...(input.callbackData === undefined ? {} : { biz_opaque_callback_data: input.callbackData }),
    });
  }
}

function parseOrThrow<S extends z.ZodType>(
  schema: S,
  value: unknown,
  message: string,
): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError(
      message,
      result.error.issues.map((i) => ({ path: i.path, message: i.message })),
    );
  }
  return result.data;
}
