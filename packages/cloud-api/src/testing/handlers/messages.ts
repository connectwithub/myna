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

/**
 * Validate a send, apply the allow list and the template checks, accept it. The
 * validation is `OutboundMessageSchema`'s, so a send naming both `to` and
 * `recipient` is refused with 100, where Meta would accept it and use `to`. With
 * an allow list set, a send by `recipient` is refused with 131030 too.
 */
function send({ state, req, res }: FakeContext): void {
  const parsed = OutboundMessageSchema.safeParse(req.body);
  if (!parsed.success) {
    sendInvalidParameter(res, zodDetails(parsed.error));
    return;
  }
  const message = parsed.data;
  // The schema lets exactly one of the two through.
  const to = message.to === undefined ? undefined : normalisePhone(message.to);
  const recipient = message.recipient;

  // A test number's allow list holds phone numbers, and a test number does not
  // deliver to business-scoped user ids, so once the list is set a `recipient` is
  // refused as well.
  const refused =
    state.allowedRecipients !== undefined &&
    (recipient !== undefined || (to !== undefined && !state.allowedRecipients.includes(to)));
  if (refused) {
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
    const template = state.templates.find((t) => t.name === name && t.language === language.code);
    if (!template) {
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
    if (recipient !== undefined && template.category === 'AUTHENTICATION') {
      sendError(res, 400, {
        code: 131062,
        type: 'OAuthException',
        message: '(#131062) Business-scoped User ID (BSUID) recipients are not supported',
        error_data: {
          messaging_product: 'whatsapp',
          details: 'Business-scoped User ID (BSUID) recipients are not supported for this message.',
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
  // As Meta answers: the WhatsApp id for a phone number, the id itself for a
  // business-scoped user id, never both.
  const contact =
    to === undefined ? { input: recipient, user_id: recipient } : { input: message.to, wa_id: to };
  sendJson(res, 200, { messaging_product: 'whatsapp', contacts: [contact], messages: [{ id }] });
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
