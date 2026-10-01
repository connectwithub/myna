import { OutboundMessageSchema } from '../../schemas/messages.js';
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

/** `POST /{phone-number-id}/messages`: validate the send, apply the allow list, accept it. */
function send({ state, req, res }: FakeContext): void {
  const parsed = OutboundMessageSchema.safeParse(req.body);
  if (!parsed.success) {
    sendInvalidParameter(res, zodDetails(parsed.error));
    return;
  }

  const to = normalisePhone(parsed.data.to);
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

  const id = newWamid();
  state.accepted.push({
    id,
    phoneNumberId: state.phoneNumberId,
    payload: parsed.data,
    acceptedAt: new Date(),
  });
  sendJson(res, 200, {
    messaging_product: 'whatsapp',
    contacts: [{ input: parsed.data.to, wa_id: to }],
    messages: [{ id }],
  });
}

export const messageRoutes: ReadonlyArray<FakeRoute> = [
  { method: 'POST', path: '/:phoneNumberId/messages', handler: send },
];
