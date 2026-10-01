import type { ValidationIssue } from '@mynakit/cloud-api';

/**
 * The recipients the send tools may message. Entries are digits only, in the
 * order given, with duplicates folded.
 */
export interface AllowList {
  /** The normalised entries. */
  readonly entries: ReadonlyArray<string>;
  /**
   * True when `to`, with surrounding spaces and a leading `+` removed, equals an
   * entry exactly. Nothing else in `to` is normalised: a value with spaces or
   * dashes is refused here and would be refused by cloud-api's validation anyway.
   */
  allows(to: string): boolean;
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

/** A comma-separated value as its trimmed, non-empty items. */
export function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * Check and normalise allow-list entries. Every bad entry is an issue at
 * `[...path, index]`, and a list with no entries at all is an issue at `path`:
 * a list that was set but allows no one would silently refuse every send, so the
 * server refuses to start instead. Issues never repeat an entry's value.
 */
export function parseAllowList(
  entries: ReadonlyArray<string>,
  path: ReadonlyArray<PropertyKey> = ['allowedRecipients'],
): { readonly allowList: AllowList | undefined; readonly issues: ReadonlyArray<ValidationIssue> } {
  const issues: ValidationIssue[] = [];
  const normalised: string[] = [];
  entries.forEach((entry, index) => {
    const digits = typeof entry === 'string' ? normaliseAllowListEntry(entry) : undefined;
    if (digits === undefined) {
      issues.push({
        path: [...path, index],
        message: `entry ${index} is not a phone number: expected 6 to 20 digits once spaces, dashes, brackets and a leading + are removed`,
      });
    } else if (!normalised.includes(digits)) {
      normalised.push(digits);
    }
  });
  if (entries.length === 0) {
    issues.push({
      path: [...path],
      message:
        'the allow list is set but holds no entries; list at least one number, or unset it to allow every recipient',
    });
  }
  if (issues.length > 0) return { allowList: undefined, issues };
  return { allowList: createAllowList(normalised), issues };
}

function createAllowList(entries: ReadonlyArray<string>): AllowList {
  const set = new Set(entries);
  return Object.freeze({
    entries: Object.freeze([...entries]),
    allows: (to: string) => set.has(to.trim().replace(/^\+/, '')),
  });
}
