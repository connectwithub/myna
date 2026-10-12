import { BusinessScopedUserIdSchema } from '../../src/schemas/messages.js';
import { FAKE_DEFAULTS, FAKE_ID_BASES } from '../../src/testing/state.js';

/**
 * Values a recording knows to be private, usually the live-test settings.
 * Empty values are ignored.
 */
export interface ScrubSecrets {
  accessToken?: string | undefined;
  phoneNumberId?: string | undefined;
  businessAccountId?: string | undefined;
  /** The recipient phone number. */
  to?: string | undefined;
  /** The recipient's business-scoped user id. */
  toUserId?: string | undefined;
  /** A recipient outside the test number's allowed list. */
  unlistedTo?: string | undefined;
}

/** Something shaped like a Meta access token. */
export const ACCESS_TOKEN_PATTERN = /EAA[A-Za-z0-9]{20,}/g;

const WAMID_PATTERN = /wamid\.[A-Za-z0-9_=+/-]+/g;

/**
 * What the scrubber writes in place of private values. Ids, names and the token
 * are the fake's defaults, so a scrubbed fixture lines up with the fake. Counted
 * placeholders are numbered by first appearance.
 */
export const PLACEHOLDERS = {
  accessToken: FAKE_DEFAULTS.accessToken,
  phoneNumberId: FAKE_DEFAULTS.phoneNumberId,
  businessAccountId: FAKE_DEFAULTS.businessAccountId,
  displayPhoneNumber: FAKE_DEFAULTS.displayPhoneNumber,
  verifiedName: FAKE_DEFAULTS.verifiedName,
  fbtraceId: 'scrubbed-fbtrace-id',
  /** A template header sample: Meta returns it as a signed media URL. */
  headerHandle: 'https://media.invalid/header-handle',
  phoneNumber: (n: number) => String(15_550_001_110 + n),
  /** Shaped like a business-scoped user id, so a scrubbed one still passes its schema. */
  userId: (n: number) => `US.scrubbed${n}`,
  /** The same for a parent business-scoped user id, which carries `ENT.` after the period. */
  parentUserId: (n: number) => `US.ENT.scrubbed${n}`,
  mediaId: (n: number) => String(FAKE_ID_BASES.media + n),
  templateId: (n: number) => String(FAKE_ID_BASES.template + n),
  otherId: (n: number) => String(900_000_000_000_000 + n),
  wamid: (n: number) => `wamid.scrubbed${n}`,
  mediaUrl: (n: number) => `https://media.invalid/${n}`,
  cursor: (n: number) => `scrubbed-cursor-${n}`,
  pagingUrl: (key: string) => `https://graph.invalid/paging/${key}`,
} as const;

type Counter =
  | 'phoneNumber'
  | 'userId'
  | 'parentUserId'
  | 'mediaId'
  | 'templateId'
  | 'otherId'
  | 'wamid'
  | 'mediaUrl'
  | 'cursor';

/** A parent business-scoped user id, which has `ENT.` after the country code. */
const PARENT_USER_ID_PATTERN = /^[A-Z]{2}\.ENT\./;

/** Below this length a value is replaced only where it is the whole string, never inside one. */
const MIN_SUBSTRING_LENGTH = 6;

/**
 * Replace every private value in a recorded response with a fixed placeholder:
 * the access token (and anything shaped like one), the phone-number and business
 * account ids, recipient and display phone numbers, business-scoped user ids
 * (`user_id`, `parent_user_id`, or a user id in `input`), media and template ids,
 * `wamid`s, verified and display names, media URLs, template header samples
 * (`example.header_handle`), paging cursors and links, and `fbtrace_id`. A value found once is also replaced wherever it appears inside
 * another string, such as an id inside an error message.
 *
 * The same input always gives the same output. The input is not changed.
 */
export function scrub<T>(value: T, secrets: ScrubSecrets = {}): T {
  const replacements = new Map<string, string>();
  const counts = new Map<Counter, number>();

  const add = (original: string, placeholder: string): void => {
    if (original !== '' && original !== placeholder && !replacements.has(original)) {
      replacements.set(original, placeholder);
    }
  };
  const addCounted = (original: string, counter: Counter): void => {
    if (original === '' || replacements.has(original)) return;
    const n = (counts.get(counter) ?? 0) + 1;
    counts.set(counter, n);
    const placeholder = PLACEHOLDERS[counter](n);
    // A placeholder met again stays itself, so scrubbing a scrubbed response changes nothing.
    if (original === placeholder) replacements.set(original, placeholder);
    else add(original, placeholder);
  };
  const addPhone = (original: string): void => {
    const digits = original.replace(/\D/g, '');
    if (digits.length >= MIN_SUBSTRING_LENGTH) addCounted(digits, 'phoneNumber');
  };
  const addUserId = (original: string): void => {
    addCounted(original, PARENT_USER_ID_PATTERN.test(original) ? 'parentUserId' : 'userId');
  };

  if (secrets.to) addPhone(secrets.to);
  if (secrets.unlistedTo) addPhone(secrets.unlistedTo);
  if (secrets.toUserId) addUserId(secrets.toUserId);
  if (secrets.accessToken) add(secrets.accessToken, PLACEHOLDERS.accessToken);
  if (secrets.phoneNumberId) add(secrets.phoneNumberId, PLACEHOLDERS.phoneNumberId);
  if (secrets.businessAccountId) {
    add(secrets.businessAccountId, PLACEHOLDERS.businessAccountId);
  }

  const collect = (node: unknown, path: ReadonlyArray<string>, parent?: object): void => {
    if (Array.isArray(node)) {
      for (const item of node) collect(item, path, node);
      return;
    }
    if (typeof node === 'object' && node !== null) {
      for (const [key, child] of Object.entries(node)) collect(child, [...path, key], node);
      return;
    }
    if (typeof node !== 'string') return;

    for (const match of node.matchAll(WAMID_PATTERN)) addCounted(match[0], 'wamid');
    const key = path.at(-1);
    const parentKey = path.at(-2);
    switch (key) {
      case 'wa_id':
        addPhone(node);
        break;
      case 'user_id':
      case 'parent_user_id':
        addUserId(node);
        break;
      case 'input':
        // The phone number or the user id a message was sent to.
        if (BusinessScopedUserIdSchema.safeParse(node).success) addUserId(node);
        else addPhone(node);
        break;
      case 'display_phone_number': {
        add(node, PLACEHOLDERS.displayPhoneNumber);
        const digits = node.replace(/\D/g, '');
        if (digits.length >= MIN_SUBSTRING_LENGTH) {
          add(digits, PLACEHOLDERS.displayPhoneNumber.replace(/\D/g, ''));
        }
        break;
      }
      case 'verified_name':
      case 'display_name':
      case 'new_display_name':
        add(node, PLACEHOLDERS.verifiedName);
        break;
      case 'url':
      case 'profile_picture_url':
        addCounted(node, 'mediaUrl');
        break;
      case 'fbtrace_id':
        add(node, PLACEHOLDERS.fbtraceId);
        break;
      case 'header_handle':
        if (parentKey === 'example') add(node, PLACEHOLDERS.headerHandle);
        break;
      case 'before':
      case 'after':
        if (parentKey === 'cursors') addCounted(node, 'cursor');
        break;
      case 'next':
      case 'previous':
        if (parentKey === 'paging') add(node, PLACEHOLDERS.pagingUrl(key));
        break;
      case 'id':
        if (!replacements.has(node) && !node.startsWith('wamid.')) {
          addCounted(node, idKind(parent));
        }
        break;
    }
  };
  collect(value, []);

  const originals = [...replacements.keys()]
    .filter((original) => original.length >= MIN_SUBSTRING_LENGTH)
    .sort((a, b) => b.length - a.length);
  const inside =
    originals.length === 0 ? undefined : new RegExp(originals.map(escapeRegExp).join('|'), 'g');

  const replace = (text: string): string => {
    const whole = replacements.get(text);
    if (whole !== undefined) return whole;
    const tokenFree = text.replace(ACCESS_TOKEN_PATTERN, PLACEHOLDERS.accessToken);
    return inside ? tokenFree.replace(inside, (m) => replacements.get(m) ?? m) : tokenFree;
  };

  const rebuild = (node: unknown): unknown => {
    if (typeof node === 'string') return replace(node);
    if (Array.isArray(node)) return node.map(rebuild);
    if (typeof node === 'object' && node !== null) {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, rebuild(v)]));
    }
    return node;
  };
  return rebuild(value) as T;
}

/** Which kind of id an object's `id` is, judged by the fields next to it. */
function idKind(parent: object | undefined): Counter {
  if (parent === undefined || Array.isArray(parent)) return 'otherId';
  const keys = Object.keys(parent);
  const has = (key: string) => keys.includes(key);
  if (has('mime_type') || has('sha256') || has('file_size')) return 'mediaId';
  // `{ id }` alone is the media upload response.
  if (keys.length === 1) return 'mediaId';
  if (has('components') || has('category') || (has('name') && has('language'))) {
    return 'templateId';
  }
  return 'otherId';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}
