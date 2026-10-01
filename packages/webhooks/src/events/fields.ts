import type {
  AccountUpdate,
  PhoneNumberNameUpdate,
  PhoneNumberQualityUpdate,
  TemplateCategoryUpdate,
  TemplateQualityUpdate,
  TemplateStatusUpdate,
  UserPreferencesUpdate,
  WebhookError,
} from '@mynakit/cloud-api';
import { type ChangeContext, eventBase, fromUnixSeconds } from './base.js';
import {
  accountUpdateKey,
  phoneNumberNameKey,
  phoneNumberQualityKey,
  templateCategoryKey,
  templateQualityKey,
  templateStatusKey,
  userPreferenceKey,
} from './keys.js';
import type {
  AccountUpdateEvent,
  PhoneNumberNameEvent,
  PhoneNumberQualityEvent,
  PlatformErrorEvent,
  TemplateCategoryEvent,
  TemplateQualityEvent,
  TemplateStatusEvent,
  UnknownChangeEvent,
  UserPreferenceEvent,
} from './types.js';

// Events of the fields other than messages and statuses. Each builder sets the
// name, the key and the base fields, and keeps Meta's object on the event; the
// fields derived from it are not set yet.

/** The event for one error of `value.errors`. It has no key. */
export function platformErrorEvent(
  _error: WebhookError,
  change: ChangeContext,
): PlatformErrorEvent {
  const base = eventBase(change, 'platform.error', undefined, fromUnixSeconds(change.time));
  return { ...base } as unknown as PlatformErrorEvent;
}

/** The event for a `message_template_status_update` change. */
export function templateStatusEvent(
  update: TemplateStatusUpdate,
  change: ChangeContext,
): TemplateStatusEvent {
  const key = templateStatusKey(String(update.message_template_id), update.event, change.time);
  const base = eventBase(change, 'template.status', key, fromUnixSeconds(change.time));
  return { ...base, update } as unknown as TemplateStatusEvent;
}

/** The event for a `message_template_quality_update` change. */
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
  return { ...base, update } as unknown as TemplateQualityEvent;
}

/** The event for a `template_category_update` change. */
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
  return { ...base, update } as unknown as TemplateCategoryEvent;
}

/** The event for an `account_update` change. */
export function accountUpdateEvent(
  update: AccountUpdate,
  change: ChangeContext,
): AccountUpdateEvent {
  const key = accountUpdateKey(change.wabaId, update.event, change.time);
  const base = eventBase(change, 'account.update', key, fromUnixSeconds(change.time));
  return { ...base, update } as unknown as AccountUpdateEvent;
}

/** The event for a `phone_number_quality_update` change. */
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
  return { ...base, update } as unknown as PhoneNumberQualityEvent;
}

/** The event for a `phone_number_name_update` change. */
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
  return { ...base, update } as unknown as PhoneNumberNameEvent;
}

/** The event for one item of a `user_preferences` change. */
export function userPreferenceEvent(
  update: UserPreferencesUpdate['user_preferences'][number],
  change: ChangeContext,
): UserPreferenceEvent {
  const key = userPreferenceKey(update.wa_id, update.category, update.value, update.timestamp);
  const occurredAt = fromUnixSeconds(update.timestamp) ?? fromUnixSeconds(change.time);
  const base = eventBase(change, 'user.preference', key, occurredAt);
  return { ...base, update } as unknown as UserPreferenceEvent;
}

/** The event for a change Myna does not type. It has no key. */
export function unknownChangeEvent(value: unknown, change: ChangeContext): UnknownChangeEvent {
  return { ...eventBase(change, 'change.unknown', undefined, fromUnixSeconds(change.time)), value };
}
