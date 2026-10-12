import type {
  AccountUpdate,
  BusinessUsernameUpdate,
  PhoneNumberNameUpdate,
  PhoneNumberQualityUpdate,
  TemplateCategoryUpdate,
  TemplateQualityUpdate,
  TemplateStatusUpdate,
  UserPreferencesUpdate,
  WebhookError,
} from '@mynakit/cloud-api';
import { type ChangeContext, eventBase, fromUnixSeconds } from './base.js';
import { classifyWebhookError } from './errors.js';
import { contactFor, userOf } from './identity.js';
import {
  accountUpdateKey,
  phoneNumberNameKey,
  phoneNumberQualityKey,
  phoneNumberUsernameKey,
  templateCategoryKey,
  templateQualityKey,
  templateStatusKey,
  userPreferenceKey,
} from './keys.js';
import type {
  AccountUpdateEvent,
  PhoneNumberNameEvent,
  PhoneNumberQualityEvent,
  PhoneNumberUsernameEvent,
  PlatformErrorEvent,
  TemplateCategoryEvent,
  TemplateQualityEvent,
  TemplateStatusEvent,
  UnknownChangeEvent,
  UserPreferenceEvent,
} from './types.js';

// Events of the fields other than messages and statuses. Each builder sets the
// name, the key and the base fields, the fields derived from Meta's object, and
// keeps the object itself as `update`. `occurredAt` is `entry.time`, except for
// a user preference, which has its own timestamp.

/**
 * The event for one error of `value.errors`: the error, classified. It has no
 * key, because Meta gives these errors no stable identifier.
 */
export function platformErrorEvent(error: WebhookError, change: ChangeContext): PlatformErrorEvent {
  const base = eventBase(change, 'platform.error', undefined, fromUnixSeconds(change.time));
  return { ...base, error: classifyWebhookError(error) };
}

/**
 * The event for a `message_template_status_update` change. `templateId` is
 * Meta's number as a string. `reason` is what Meta sent, which is `NONE` for an
 * approval; Meta's `disable_info`, `other_info` and `rejection_info` are on
 * `update`.
 */
export function templateStatusEvent(
  update: TemplateStatusUpdate,
  change: ChangeContext,
): TemplateStatusEvent {
  const key = templateStatusKey(String(update.message_template_id), update.event, change.time);
  const base = eventBase(change, 'template.status', key, fromUnixSeconds(change.time));
  return {
    ...base,
    templateId: String(update.message_template_id),
    templateName: update.message_template_name,
    language: update.message_template_language,
    event: update.event,
    reason: update.reason ?? undefined,
    update,
  };
}

/** The event for a `message_template_quality_update` change. `templateId` is Meta's number as a string. */
export function templateQualityEvent(
  update: TemplateQualityUpdate,
  change: ChangeContext,
): TemplateQualityEvent {
  const key = templateQualityKey(
    String(update.message_template_id),
    update.new_quality_score,
    change.time,
  );
  const base = eventBase(change, 'template.quality', key, fromUnixSeconds(change.time));
  return {
    ...base,
    templateId: String(update.message_template_id),
    previousScore: update.previous_quality_score,
    newScore: update.new_quality_score,
    update,
  };
}

/**
 * The event for a `template_category_update` change. An announcement of a coming
 * change has `correctCategory` and `effectiveAt` (Meta's
 * `category_update_timestamp`); a completed change has `previousCategory`.
 * `templateId` is Meta's number as a string.
 */
export function templateCategoryEvent(
  update: TemplateCategoryUpdate,
  change: ChangeContext,
): TemplateCategoryEvent {
  const key = templateCategoryKey(
    String(update.message_template_id),
    update.new_category,
    change.time,
  );
  const base = eventBase(change, 'template.category', key, fromUnixSeconds(change.time));
  return {
    ...base,
    templateId: String(update.message_template_id),
    newCategory: update.new_category,
    previousCategory: update.previous_category,
    correctCategory: update.correct_category,
    effectiveAt: fromUnixSeconds(update.category_update_timestamp),
    update,
  };
}

/**
 * The event for an `account_update` change. Meta's `violation_info`,
 * `ban_info`, `restriction_info` and `waba_info` are on `update`.
 */
export function accountUpdateEvent(
  update: AccountUpdate,
  change: ChangeContext,
): AccountUpdateEvent {
  const key = accountUpdateKey(change.wabaId, update.event, change.time);
  const base = eventBase(change, 'account.update', key, fromUnixSeconds(change.time));
  return { ...base, event: update.event, update };
}

/**
 * The event for a `phone_number_quality_update` change. The limits are on
 * `update` as Meta sent them: `max_daily_conversations_per_business`, which
 * replaced `current_limit` in February 2026, and `old_limit`.
 */
export function phoneNumberQualityEvent(
  update: PhoneNumberQualityUpdate,
  change: ChangeContext,
): PhoneNumberQualityEvent {
  const key = phoneNumberQualityKey(
    change.wabaId,
    update.display_phone_number,
    update.event,
    change.time,
  );
  const base = eventBase(change, 'phone_number.quality', key, fromUnixSeconds(change.time));
  return { ...base, event: update.event, update };
}

/**
 * The event for a `phone_number_name_update` change. Meta's `rejection_reason`
 * and the number's `display_phone_number` are on `update`.
 */
export function phoneNumberNameEvent(
  update: PhoneNumberNameUpdate,
  change: ChangeContext,
): PhoneNumberNameEvent {
  const key = phoneNumberNameKey(
    change.wabaId,
    update.display_phone_number,
    update.decision,
    change.time,
  );
  const base = eventBase(change, 'phone_number.name', key, fromUnixSeconds(change.time));
  return {
    ...base,
    decision: update.decision,
    requestedName: update.requested_verified_name,
    update,
  };
}

/**
 * The event for a `business_username_updates` change: the business number's
 * username, its new status, and Meta's `context` (`revoked` when Meta revoked
 * it). A `deleted` username has no `username`. The number's
 * `display_phone_number` is on `update`.
 */
export function phoneNumberUsernameEvent(
  update: BusinessUsernameUpdate,
  change: ChangeContext,
): PhoneNumberUsernameEvent {
  const key = phoneNumberUsernameKey(
    change.wabaId,
    update.display_phone_number,
    update.status,
    update.username,
    change.time,
  );
  const base = eventBase(change, 'phone_number.username', key, fromUnixSeconds(change.time));
  return {
    ...base,
    username: update.username,
    status: update.status,
    context: update.context,
    update,
  };
}

/**
 * The event for one item of a `user_preferences` change: who (`waId`, and the
 * business-scoped `userId`; Meta leaves the `wa_id` out when it cannot share the
 * user's phone number), what the preference is about, and `stop` or `resume`.
 * `user` is the user, business-scoped user id first, each id the item leaves out
 * taken from its `value.contacts` entry, matched as for a message. `occurredAt`
 * is the item's own timestamp, or `entry.time` when it has none. Meta's `detail`
 * is on `update`.
 */
export function userPreferenceEvent(
  update: UserPreferencesUpdate['user_preferences'][number],
  change: ChangeContext,
): UserPreferenceEvent {
  const contact = contactFor(change.contacts, update.wa_id, update.user_id);
  const ids = { userId: update.user_id, parentUserId: update.parent_user_id, phone: update.wa_id };
  const user = userOf(ids, contact);
  const key = userPreferenceKey(
    update.wa_id,
    update.category,
    update.value,
    update.timestamp,
    user?.key ?? update.user_id,
  );
  const occurredAt = fromUnixSeconds(update.timestamp) ?? fromUnixSeconds(change.time);
  const base = eventBase(change, 'user.preference', key, occurredAt);
  return {
    ...base,
    waId: update.wa_id,
    userId: update.user_id,
    user,
    category: update.category,
    preference: update.value,
    update,
  };
}

/** The event for a change Myna does not type. It has no key. */
export function unknownChangeEvent(value: unknown, change: ChangeContext): UnknownChangeEvent {
  return { ...eventBase(change, 'change.unknown', undefined, fromUnixSeconds(change.time)), value };
}
