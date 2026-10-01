import type { MessageStatus, Pricing, WebhookError, WebhookPayload } from '@mynakit/cloud-api';
import type { BuildInput } from '../types.js';
import {
  type BuildContext,
  type Builders,
  envelope,
  itemTimestamp,
  messagesValue,
  optional,
  sampleUserId,
} from './context.js';
import { webhookError } from './errors.js';

/** The status event names. */
type StatusName = Extract<keyof BuildInput, `status.${string}`>;

/** Fields every status builder accepts. */
type StatusFields = BuildInput['status.sent'];

/**
 * How Meta prices a reply inside the customer service window under per-message
 * pricing. The status builders put it on `sent` and `delivered` by default.
 */
export const SERVICE_PRICING: Pricing = {
  billable: false,
  pricing_model: 'PMP',
  type: 'free_customer_service',
  category: 'service',
};

/**
 * One status of an outbound message in a `messages` change. `pricing` is set
 * when the input gives one, or when `priced` and the input does not say `null`.
 * Like Graph API v24.0 and later, it carries no `conversation` unless asked.
 * With `recipientId: null` the recipient is named by the business-scoped user id
 * alone, as Meta does when it cannot share the recipient's phone number.
 */
function status(
  context: BuildContext,
  input: StatusFields,
  value: string,
  priced: boolean,
  errors?: ReadonlyArray<WebhookError>,
): WebhookPayload {
  const pricing =
    input.pricing === null ? undefined : (input.pricing ?? (priced ? SERVICE_PRICING : undefined));
  const recipientId = input.recipientId === null ? undefined : (input.recipientId ?? context.user);
  const recipientUserId =
    input.recipientUserId ?? (input.recipientId === null ? sampleUserId(context.user) : undefined);
  const update = {
    id: input.messageId ?? context.nextMessageId(),
    status: value,
    timestamp: itemTimestamp(input.timestamp, context),
    ...optional('recipient_id', recipientId),
    ...optional('recipient_user_id', recipientUserId),
    ...optional('biz_opaque_callback_data', input.callbackData),
    ...optional('conversation', input.conversation),
    ...optional('pricing', pricing),
    ...optional('errors', errors),
  } as MessageStatus;
  return envelope(context, 'messages', messagesValue(context, { statuses: [update] }));
}

/** One builder per status event name. */
export const statusBuilders: Builders<StatusName> = {
  'status.sent': (context, input) => status(context, input, 'sent', true),
  'status.delivered': (context, input) => status(context, input, 'delivered', true),
  'status.read': (context, input) => status(context, input, 'read', false),
  'status.played': (context, input) => status(context, input, 'played', false),
  'status.failed': (context, input) =>
    status(context, input, 'failed', false, [webhookError(input, 131026)]),
  'status.deleted': (context, input) => status(context, input, 'deleted', false),
  'status.unknown': (context, input) => status(context, input, input.status ?? 'warning', false),
};
