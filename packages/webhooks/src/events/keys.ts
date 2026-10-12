/**
 * Dedupe keys, one function per kind of row in Myna's event table. A key is
 * built only from Meta's identifiers, so the same event has the same key in
 * every delivery, whatever else shares its body. `platform.error` and
 * `change.unknown` have no stable identifier and therefore no key.
 *
 * `time` is `entry.time`. It is part of the update keys so that a genuine repeat
 * (approved, paused, approved again) is not dropped as a duplicate; when it is
 * absent its place in the key is empty.
 */

/** Text of one key part: the value, or empty when it is absent. */
function part(value: string | number | undefined): string {
  return value === undefined ? '' : String(value);
}

/** `message:{id}`, for every `message.*` event. `id` is the message's own id, also for an edit. */
export function messageKey(id: string): string {
  return `message:${id}`;
}

/** `status:{id}:{status}`, for every `status.*` event, with the status as Meta sent it. */
export function statusKey(id: string, status: string): string {
  return `status:${id}:${status}`;
}

/** `template.status:{templateId}:{event}:{time}`. */
export function templateStatusKey(
  templateId: string,
  event: string,
  time: number | undefined,
): string {
  return `template.status:${templateId}:${event}:${part(time)}`;
}

/** `template.quality:{templateId}:{new_quality_score}:{time}`. */
export function templateQualityKey(
  templateId: string,
  newScore: string,
  time: number | undefined,
): string {
  return `template.quality:${templateId}:${newScore}:${part(time)}`;
}

/** `template.category:{templateId}:{new_category}:{time}`. */
export function templateCategoryKey(
  templateId: string,
  newCategory: string,
  time: number | undefined,
): string {
  return `template.category:${templateId}:${newCategory}:${part(time)}`;
}

/** `account.update:{wabaId}:{event}:{time}`. */
export function accountUpdateKey(wabaId: string, event: string, time: number | undefined): string {
  return `account.update:${wabaId}:${event}:${part(time)}`;
}

/** `phone_number.quality:{wabaId}:{display_phone_number}:{event}:{time}`. */
export function phoneNumberQualityKey(
  wabaId: string,
  displayPhoneNumber: string | undefined,
  event: string,
  time: number | undefined,
): string {
  return `phone_number.quality:${wabaId}:${part(displayPhoneNumber)}:${event}:${part(time)}`;
}

/** `phone_number.name:{wabaId}:{display_phone_number}:{decision}:{time}`. */
export function phoneNumberNameKey(
  wabaId: string,
  displayPhoneNumber: string | undefined,
  decision: string,
  time: number | undefined,
): string {
  return `phone_number.name:${wabaId}:${part(displayPhoneNumber)}:${decision}:${part(time)}`;
}

/**
 * `phone_number.username:{wabaId}:{display_phone_number}:{status}:{username}:{time}`.
 * A `deleted` username has no `username`, so its place in the key is empty.
 */
export function phoneNumberUsernameKey(
  wabaId: string,
  displayPhoneNumber: string | undefined,
  status: string,
  username: string | undefined,
  time: number | undefined,
): string {
  return `phone_number.username:${wabaId}:${part(displayPhoneNumber)}:${status}:${part(username)}:${part(time)}`;
}

/**
 * `user.preference:{user}:{category}:{value}:{timestamp}`, with the item's own
 * timestamp. `user` is the user's key (the business-scoped user id the item or
 * its contact names, else their phone number), so a redelivery that gains or
 * loses the phone number keeps its key; with no `userKey`, the `wa_id` takes its
 * place. A user id and a phone number cannot collide, since a user id starts with
 * a country code and a period.
 */
export function userPreferenceKey(
  waId: string | undefined,
  category: string,
  value: string,
  timestamp: string | number | undefined,
  userKey?: string | undefined,
): string {
  return `user.preference:${part(userKey ?? waId)}:${category}:${value}:${part(timestamp)}`;
}
