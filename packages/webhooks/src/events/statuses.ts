import type { DeliveryStatus, MessageStatus } from '@mynakit/cloud-api';
import { type ChangeContext, eventBase, fromUnixSeconds } from './base.js';
import { classifyWebhookError } from './errors.js';
import { contactFor, userOf } from './identity.js';
import { statusKey } from './keys.js';
import type { StatusEvent, StatusEventKind } from './types.js';

/** The status update Meta sent with `status` equal to `S`. */
type Wire<S extends DeliveryStatus> = Extract<MessageStatus, { status: S }>;

function isStatus<S extends DeliveryStatus>(update: MessageStatus, status: S): update is Wire<S> {
  return update.status === status;
}

/** The base fields and the fields every status event has, for the event called `name`. */
function shared<N extends `status.${StatusEventKind}`>(
  name: N,
  update: MessageStatus,
  change: ChangeContext,
) {
  const contact =
    update.recipient_type === 'group'
      ? undefined
      : contactFor(change.contacts, update.recipient_id, update.recipient_user_id);
  const ids = {
    userId: update.recipient_user_id,
    parentUserId: update.recipient_parent_user_id,
    phone: update.recipient_id,
  };
  return {
    ...eventBase(
      change,
      name,
      statusKey(update.id, update.status),
      fromUnixSeconds(update.timestamp),
    ),
    messageId: update.id,
    recipientId: update.recipient_id,
    recipientUserId: update.recipient_user_id,
    contact,
    user: update.recipient_type === 'group' ? undefined : userOf(ids, contact),
    callbackData: update.biz_opaque_callback_data,
    pricing: update.pricing,
    conversation: update.conversation,
    errors: (update.errors ?? []).map(classifyWebhookError),
  };
}

/**
 * The event for one status update: its name, key and base fields, the status as
 * Meta sent it, and the fields every status event has.
 *
 * `recipientId` is the recipient's phone number and `recipientUserId` their
 * business-scoped user id; Meta leaves the number out when the message went to a
 * user id and it cannot share the number. `contact` is the `value.contacts` entry
 * whose `wa_id` equals `recipientId` or whose `user_id` equals `recipientUserId`,
 * else the only entry (unless its `user_id` names someone else), else
 * `undefined`; Meta sends contacts with `sent`, `delivered` and `read`. `user` is
 * the recipient, business-scoped user id first, each id the status leaves out
 * taken from `contact`. Both are `undefined` for a status whose `recipient_type`
 * is `group`, which names a group rather than a user.
 *
 * `occurredAt` is the update's own `timestamp`. `callbackData`, `pricing` and
 * `conversation` are Meta's values when the update carries them and `undefined`
 * otherwise (Meta puts `pricing` on `sent` and on one of `delivered` and `read`,
 * and from v24.0 sends `conversation` only inside a free entry point window).
 * `errors` holds Meta's errors, each classified; it is `[]` when there are none,
 * which is the case for every status except `failed`.
 *
 * A status Meta does not document becomes `status.unknown`, with `status` set to
 * the value received.
 */
export function statusEvent(update: MessageStatus, change: ChangeContext): StatusEvent {
  if (isStatus(update, 'sent')) {
    return { ...shared('status.sent', update, change), status: 'sent', update };
  }
  if (isStatus(update, 'delivered')) {
    return { ...shared('status.delivered', update, change), status: 'delivered', update };
  }
  if (isStatus(update, 'read')) {
    return { ...shared('status.read', update, change), status: 'read', update };
  }
  if (isStatus(update, 'played')) {
    return { ...shared('status.played', update, change), status: 'played', update };
  }
  if (isStatus(update, 'failed')) {
    return { ...shared('status.failed', update, change), status: 'failed', update };
  }
  if (isStatus(update, 'deleted')) {
    return { ...shared('status.deleted', update, change), status: 'deleted', update };
  }
  return { ...shared('status.unknown', update, change), status: update.status, update };
}
