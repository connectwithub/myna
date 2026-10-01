import { MarkReadRequestSchema, OutboundMessageSchema } from '../../schemas/messages.js';
import {
  type FakeContext,
  type FakeRoute,
  newWamid,
  normalisePhone,
  sendError,
  sendInvalidParameter,
  sendJson,
  zodDetails,
} from '../state.js';

/**
 * `POST /{phone-number-id}/messages`. The edge takes both sends and
 * mark-as-read requests; a body with a `status` field is the latter.
 */
function messages(context: FakeContext): void {
  const { body } = context.req;
  if (typeof body === 'object' && body !== null && 'status' in body) {
    markRead(context);
    return;
  }
  send(context);
}

/** Validate a send, apply the allow list and the template check, accept it. */
function send({ state, req, res }: FakeContext): void {
  const parsed = OutboundMessageSchema.safeParse(req.body);
  if (!parsed.success) {
    sendInvalidParameter(res, zodDetails(parsed.error));
    return;
  }
  const message = parsed.data;

  const to = normalisePhone(message.to);
  if (state.allowedRecipients && !state.allowedRecipients.includes(to)) {
    sendError(res, 400, {
      code: 131030,
      type: 'OAuthException',
      message: '(#131030) Recipient phone number not in allowed list',
      error_data: {
        messaging_product: 'whatsapp',
        details:
          'Recipient phone number not in allowed list: Add recipient phone number to recipient list and try again.',
      },
    });
    return;
  }

  if (message.type === 'template' && state.strictTemplates) {
    const { name, language } = message.template;
    const known = state.templates.some((t) => t.name === name && t.language === language.code);
    if (!known) {
      sendError(res, 404, {
        code: 132001,
        type: 'OAuthException',
        message: '(#132001) Template name does not exist in the translation',
        error_data: {
          messaging_product: 'whatsapp',
          details: `template name (${name}) does not exist in ${language.code}`,
        },
      });
      return;
    }
  }

  const id = newWamid();
  state.accepted.push({
    id,
    phoneNumberId: state.phoneNumberId,
    payload: message,
    acceptedAt: new Date(),
  });
  sendJson(res, 200, {
    messaging_product: 'whatsapp',
    contacts: [{ input: message.to, wa_id: to }],
    messages: [{ id }],
  });
}

/**
 * Record a mark-as-read request (with or without a typing indicator) under the
 * id of the message it marks. Not a send, so the allow list does not apply.
 */
function markRead({ state, req, res }: FakeContext): void {
  const parsed = MarkReadRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendInvalidParameter(res, zodDetails(parsed.error));
    return;
  }
  state.readReceipts.push({
    id: parsed.data.message_id,
    phoneNumberId: state.phoneNumberId,
    payload: parsed.data,
    acceptedAt: new Date(),
  });
  sendJson(res, 200, { success: true });
}

export const messageRoutes: ReadonlyArray<FakeRoute> = [
  { method: 'POST', path: '/:phoneNumberId/messages', handler: messages },
];
