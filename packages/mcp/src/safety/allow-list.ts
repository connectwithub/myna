import {
  BusinessScopedUserIdSchema,
  type SendTarget,
  type ValidationIssue,
} from '@mynakit/cloud-api';

/**
 * The recipients the send tools may message: phone numbers, matched against a
 * message's `to`, and business-scoped user ids, matched against its `recipient`.
 * Each list is in the order given, with duplicates folded.
 */
export interface AllowList {
  /** The phone numbers, as digits only. */
  readonly phones: ReadonlyArray<string>;
  /** The business-scoped user ids, whole and as given (trimmed). */
  readonly userIds: ReadonlyArray<string>;
  /**
   * True when the message goes to someone on the list. A `to`, with surrounding
   * spaces and a leading `+` removed, must equal a phone exactly; nothing else in
   * `to` is normalised, so a value with spaces or dashes is refused here and would
   * be refused by cloud-api's validation anyway. A `recipient`, with surrounding
   * spaces removed, must equal a user id exactly, letter case included. A target
   * that names neither or both of `to` and `recipient` is never allowed.
   */
  allows(target: SendTarget): boolean;
}

/** The shape of a recipient once normalised: what cloud-api's `RecipientSchema` accepts, without `+`. */
const RECIPIENT_DIGITS = /^\d{6,20}$/;

/**
 * An allow-list entry as digits: spaces, `-`, `(`, `)` and a leading `+`
 * removed. `undefined` when what is left is not 6 to 20 digits.
 */
export function normaliseAllowListEntry(entry: string): string | undefined {
  const digits = entry.replace(/[\s\-()]/g, '').replace(/^\+/, '');
  return RECIPIENT_DIGITS.test(digits) ? digits : undefined;
}

/**
 * An allow-list entry as a business-scoped user id: the entry with surrounding
 * spaces removed, kept whole. `undefined` when it is not shaped like one, which
 * includes a lowercase country code.
 */
export function normaliseAllowListUserId(entry: string): string | undefined {
  const userId = entry.trim();
  return BusinessScopedUserIdSchema.safeParse(userId).success ? userId : undefined;
}

/** A comma-separated value as its trimmed, non-empty items. */
export function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * Check and normalise allow-list entries, each a phone number or a
 * business-scoped user id. Every bad entry is an issue at `[...path, index]`,
 * and a list with no entries at all is an issue at `path`: a list that was set
 * but allows no one would silently refuse every send, so the server refuses to
 * start instead. Issues never repeat an entry's value.
 */
export function parseAllowList(
  entries: ReadonlyArray<string>,
  path: ReadonlyArray<PropertyKey> = ['allowedRecipients'],
): { readonly allowList: AllowList | undefined; readonly issues: ReadonlyArray<ValidationIssue> } {
  const issues: ValidationIssue[] = [];
  const phones: string[] = [];
  const userIds: string[] = [];
  entries.forEach((entry, index) => {
    const digits = typeof entry === 'string' ? normaliseAllowListEntry(entry) : undefined;
    const userId = typeof entry === 'string' ? normaliseAllowListUserId(entry) : undefined;
    if (digits !== undefined) {
      if (!phones.includes(digits)) phones.push(digits);
    } else if (userId !== undefined) {
      if (!userIds.includes(userId)) userIds.push(userId);
    } else {
      issues.push({
        path: [...path, index],
        message: `entry ${index} is neither a phone number nor a business-scoped user id: expected 6 to 20 digits once spaces, dashes, brackets and a leading + are removed, or a user id such as US.abc123 with its country code in capitals`,
      });
    }
  });
  if (entries.length === 0) {
    issues.push({
      path: [...path],
      message:
        'the allow list is set but holds no entries; list at least one phone number or business-scoped user id, or unset it to allow every recipient',
    });
  }
  if (issues.length > 0) return { allowList: undefined, issues };
  return { allowList: createAllowList(phones, userIds), issues };
}

function createAllowList(phones: ReadonlyArray<string>, userIds: ReadonlyArray<string>): AllowList {
  const phoneSet = new Set(phones);
  const userIdSet = new Set(userIds);
  return Object.freeze({
    phones: Object.freeze([...phones]),
    userIds: Object.freeze([...userIds]),
    allows: (target: SendTarget) => {
      const { to, recipient } = target;
      if ((to === undefined) === (recipient === undefined)) return false;
      if (to !== undefined) return phoneSet.has(to.trim().replace(/^\+/, ''));
      return userIdSet.has((recipient ?? '').trim());
    },
  });
}
