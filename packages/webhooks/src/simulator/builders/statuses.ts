import type {
  InboundContact,
  MessageStatus,
  Pricing,
  WebhookError,
  WebhookPayload,
} from '@mynakit/cloud-api';
import type { BuildInput } from '../types.js';
import {
  type BuildContext,
  type Builders,
  envelope,
  itemTimestamp,
  messagesValue,
  optional,
  userIds,
} from './context.js';
import { webhookError } from './errors.js';

/** The status event names. */
type StatusName = Extract<keyof BuildInput, `status.${string}`>;

/** Fields every status builder accepts, with the username of `delivered` and `read`. */
type StatusFields = BuildInput['status.delivered'];

/** How one status differs from the others. */
interface Shape {
  /** Price the status unless the input says `null`. */
  readonly priced?: boolean;
  /**
   * List the recipient in `contacts`, as Meta does for `sent`, `delivered` and
   * `read`; `username` adds their username, which `sent` leaves out.
   */
  readonly contact?: 'profile' | 'username';
  /**
   * The errors of a `failed` status, which names a recipient the message was
   * sent to by phone number with that number alone.
   */
  readonly errors?: ReadonlyArray<WebhookError>;
}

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
 * The recipient is named by phone number and business-scoped user id, as Meta
 * does; with `recipientId: null` by the user id alone, as for a message sent to
 * a user id when Meta cannot share the recipient's phone number.
 */
function status(
  context: BuildContext,
  input: StatusFields,
  value: string,
  shape: Shape = {},
): WebhookPayload {
  const pricing =
    input.pricing === null
      ? undefined
      : (input.pricing ?? (shape.priced === true ? SERVICE_PRICING : undefined));
  const { phone, userId, parentUserId } = userIds(
    context,
    { phone: input.recipientId, userId: input.recipientUserId, parentUserId: input.parentUserId },
    shape.errors !== undefined,
  );
  const update = {
    id: input.messageId ?? context.nextMessageId(),
    status: value,
    timestamp: itemTimestamp(input.timestamp, context),
    ...optional('recipient_id', phone),
    ...optional('recipient_user_id', userId),
    ...optional('recipient_parent_user_id', parentUserId),
    ...optional('biz_opaque_callback_data', input.callbackData),
    ...optional('conversation', input.conversation),
    ...optional('pricing', pricing),
    ...optional('errors', shape.errors),
  } as MessageStatus;
  const contacts: InboundContact[] | undefined =
    shape.contact === undefined
      ? undefined
      : [
          {
            profile: {
              name: context.profileName,
              ...optional('username', shape.contact === 'username' ? input.username : undefined),
            },
            ...optional('wa_id', phone),
            ...optional('user_id', userId),
            ...optional('parent_user_id', parentUserId),
          },
        ];
  return envelope(
    context,
    'messages',
    messagesValue(context, { ...optional('contacts', contacts), statuses: [update] }),
  );
}

/** One builder per status event name. */
export const statusBuilders: Builders<StatusName> = {
  'status.sent': (context, input) =>
    status(context, input, 'sent', { priced: true, contact: 'profile' }),
  'status.delivered': (context, input) =>
    status(context, input, 'delivered', { priced: true, contact: 'username' }),
  'status.read': (context, input) => status(context, input, 'read', { contact: 'username' }),
  'status.played': (context, input) => status(context, input, 'played'),
  'status.failed': (context, input) =>
    status(context, input, 'failed', { errors: [webhookError(input, 131026)] }),
  'status.deleted': (context, input) => status(context, input, 'deleted'),
  'status.unknown': (context, input) => status(context, input, input.status ?? 'warning'),
};
