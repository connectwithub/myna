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
 * `user.preference:{wa_id}:{category}:{value}:{timestamp}`, with the item's own
 * timestamp. When Meta leaves the `wa_id` out (a user with a username whose phone
 * number it cannot share), the business-scoped `user_id` takes its place; the two
 * cannot collide, since a user id starts with a country code and a period.
 */
export function userPreferenceKey(
  waId: string | undefined,
  category: string,
  value: string,
  timestamp: string | number | undefined,
  userId?: string | undefined,
): string {
  return `user.preference:${part(waId ?? userId)}:${category}:${value}:${part(timestamp)}`;
}
