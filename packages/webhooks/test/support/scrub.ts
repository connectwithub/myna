import { SIMULATOR_DEFAULTS } from '../../src/defaults.js';

/**
 * Values a recording knows to be private, usually the live-test settings.
 * Empty values are ignored.
 */
export interface ScrubSecrets {
  accessToken?: string | undefined;
  phoneNumberId?: string | undefined;
  businessAccountId?: string | undefined;
  /** Phone numbers known to be in the recording, with or without `+`. */
  phoneNumbers?: ReadonlyArray<string> | undefined;
}

/** Something shaped like a Meta access token. */
export const ACCESS_TOKEN_PATTERN = /EAA[A-Za-z0-9]{20,}/g;

const WAMID_PATTERN = /wamid\.[A-Za-z0-9_=+/-]+/g;

/**
 * What the scrubber writes in place of private values. The business account,
 * phone-number id, display number, first user and first profile name are the
 * simulator's defaults, which are the fake Graph API's, so a scrubbed recording
 * lines up with both. Counted placeholders are numbered by first appearance.
 */
export const PLACEHOLDERS = {
  accessToken: 'test-access-token',
  businessAccountId: SIMULATOR_DEFAULTS.businessAccountId,
  phoneNumberId: SIMULATOR_DEFAULTS.phoneNumberId,
  displayPhoneNumber: SIMULATOR_DEFAULTS.displayPhoneNumber,
  verifiedName: 'Myna Test',
  birthday: '2000-01-01',
  coordinate: 0,
  phoneNumber: (n: number) => String(15_550_001_110 + n),
  name: (n: number) =>
    n === 1 ? SIMULATOR_DEFAULTS.profileName : `${SIMULATOR_DEFAULTS.profileName} ${n}`,
  wamid: (n: number) => `wamid.scrubbed${n}`,
  mediaId: (n: number) => String(300_000_000_000_000 + n),
  templateId: (n: number) => 400_000_000_000_000 + n,
  otherId: (n: number) => String(900_000_000_000_000 + n),
  mediaUrl: (n: number) => `https://media.invalid/${n}`,
  url: (n: number) => `https://scrubbed.invalid/${n}`,
  email: (n: number) => `user${n}@example.invalid`,
  text: (n: number) => `scrubbed text ${n}`,
  token: (n: number) => `scrubbed-${n}`,
  /**
   * The vCard Meta sends with a shared contact, rebuilt from placeholders only
   * and base64-encoded as Meta encodes it.
   */
  vcard: (name: string, numbers: ReadonlyArray<string>) =>
    Buffer.from(
      [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `N:;${name};;;`,
        `FN:${name}`,
        ...numbers.map((number) => `TEL;type=CELL:${number}`),
        'END:VCARD',
      ].join('\n'),
      'utf8',
    ).toString('base64'),
} as const;

/**
 * True for a value the scrubber writes: a placeholder phone number or id, so a
 * fixture check can tell them from real ones.
 */
export function isPlaceholder(value: string): boolean {
  return (
    value === PLACEHOLDERS.displayPhoneNumber ||
    value === PLACEHOLDERS.businessAccountId ||
    value === PLACEHOLDERS.phoneNumberId ||
    /^1555000\d{4}$/.test(value) ||
    /^[349]0{8}\d{6}$/.test(value)
  );
}

type Counter =
  | 'phoneNumber'
  | 'name'
  | 'wamid'
  | 'mediaId'
  | 'otherId'
  | 'mediaUrl'
  | 'url'
  | 'email'
  | 'text'
  | 'token';

/** Below this length an identifier is replaced only as a whole value, never inside a string. */
export const MIN_SUBSTRING_LENGTH = 6;

const MEDIA_KEYS = new Set(['image', 'video', 'audio', 'document', 'sticker']);
const PHONE_KEYS = new Set([
  'from',
  'wa_id',
  'recipient_id',
  'recipient_participant_id',
  'customer',
]);
const NAME_KEYS = new Set([
  'formatted_name',
  'first_name',
  'last_name',
  'middle_name',
  'suffix',
  'prefix',
]);
const OTHER_ID_KEYS = new Set([
  'source_id',
  'catalog_id',
  'owner_business_id',
  'ad_account_linked',
  'partner_app_id',
  'solution_id',
  'client_business_id',
]);
const URL_KEYS = new Set(['source_url', 'image_url', 'video_url', 'thumbnail_url']);
const TOKEN_KEYS = new Set([
  'from_user_id',
  'user_id',
  'recipient_user_id',
  'parent_user_id',
  'from_parent_user_id',
  'recipient_parent_user_id',
  'previous_user_id',
  'previous_parent_user_id',
  'ctwa_clid',
  'biz_opaque_callback_data',
  'identity_key_hash',
  'recipient_identity_key_hash',
  'group_id',
  'product_retailer_id',
  'sha256',
  'flow_token',
  'identity',
]);
const TEXT_KEYS = new Set(['body', 'caption', 'filename', 'headline']);
/** Keys that are free text only under these parents; elsewhere they are Meta's own values. */
const TEXT_UNDER: Readonly<Record<string, ReadonlySet<string>>> = {
  title: new Set(['button_reply', 'list_reply', 'org']),
  description: new Set(['list_reply']),
  text: new Set(['button', 'welcome_message', 'order']),
  payload: new Set(['button']),
  name: new Set(['location']),
  address: new Set(['location']),
  company: new Set(['org']),
  department: new Set(['org']),
  street: new Set(['addresses']),
  city: new Set(['addresses']),
  state: new Set(['addresses']),
  zip: new Set(['addresses']),
  country: new Set(['addresses']),
  country_code: new Set(['addresses']),
};

/**
 * Replace every private value in a recorded webhook body with a fixed
 * placeholder: phone numbers and WhatsApp ids, business-scoped user ids (current
 * and previous) and usernames (users' and the business's), profile and contact
 * names, the business account and phone-number ids, `wamid`s, media ids and
 * URLs, message text, captions, file names, locations, contact cards, referral
 * fields, callback data, flow answers and tokens, identity key hashes,
 * conversation and group ids, template ids, and anything shaped like an access
 * token.
 *
 * A contact's `vcard` repeats its name and numbers inside base64, so it is not
 * edited: the whole value is replaced by a new vCard that holds only the
 * placeholders the contact's name and numbers were given, encoded the same way.
 * Nothing of the original is decoded or kept.
 *
 * Keys, value types and Meta's enumerated values (`type`, `status`, `field`,
 * `event`, error codes, …) are kept. An identifier found once is also replaced
 * wherever it appears inside another string, such as a number inside an error's
 * details. The same input always gives the same output, and a `wamid` that a
 * message and a later status share gets the same placeholder. The input is not
 * changed.
 */
export function scrub<T>(value: T, secrets: ScrubSecrets = {}): T {
  /** Identifiers: replaced as whole values and inside other strings. */
  const identifiers = new Map<string, string>();
  /** Free text and names: replaced only as whole values. */
  const texts = new Map<string, string>();
  const templateIds = new Map<string, number>();
  const counts = new Map<Counter, number>();

  const next = (counter: Counter): number => {
    const n = (counts.get(counter) ?? 0) + 1;
    counts.set(counter, n);
    return n;
  };
  const identifier = (original: string, placeholder: () => string): string => {
    if (original === '') return original;
    const known = identifiers.get(original);
    if (known !== undefined) return known;
    const created = placeholder();
    identifiers.set(original, created);
    return created;
  };
  const counted = (original: string, counter: Exclude<Counter, 'text' | 'name'>) =>
    identifier(original, () => {
      const n = next(counter);
      return counter === 'phoneNumber' ? PLACEHOLDERS.phoneNumber(n) : PLACEHOLDERS[counter](n);
    });
  const text = (original: string, counter: 'text' | 'name'): string => {
    const known = texts.get(original);
    if (known !== undefined) return known;
    const created = PLACEHOLDERS[counter](next(counter));
    texts.set(original, created);
    return created;
  };
  const phone = (original: string): string => {
    const digits = original.replace(/\D/g, '');
    if (digits.length < MIN_SUBSTRING_LENGTH) return counted(original, 'token');
    const placeholder = counted(digits, 'phoneNumber');
    if (original !== digits) identifiers.set(original, `+${placeholder}`);
    return identifiers.get(original) ?? placeholder;
  };

  if (secrets.businessAccountId) {
    identifiers.set(secrets.businessAccountId, PLACEHOLDERS.businessAccountId);
  }
  if (secrets.phoneNumberId) identifiers.set(secrets.phoneNumberId, PLACEHOLDERS.phoneNumberId);
  if (secrets.accessToken) identifiers.set(secrets.accessToken, PLACEHOLDERS.accessToken);
  for (const number of secrets.phoneNumbers ?? []) if (number) phone(number);

  const scrubString = (node: string, key: string | undefined, parent: ParentInfo): string => {
    for (const match of node.matchAll(WAMID_PATTERN)) counted(match[0], 'wamid');
    if (key === undefined) return node;
    // Replaced again with the contact's own placeholders once its name and numbers are scrubbed.
    if (key === 'vcard') return PLACEHOLDERS.vcard(PLACEHOLDERS.name(1), []);
    if (node.startsWith('wamid.')) return identifiers.get(node) ?? node;
    if (PHONE_KEYS.has(key) || key === 'phone') {
      return /\d/.test(node) ? phone(node) : counted(node, 'token');
    }
    if (key === 'display_phone_number') {
      const digits = node.replace(/\D/g, '');
      if (digits.length >= MIN_SUBSTRING_LENGTH) {
        identifiers.set(digits, PLACEHOLDERS.displayPhoneNumber);
      }
      return identifier(node, () => PLACEHOLDERS.displayPhoneNumber);
    }
    if (key === 'phone_number_id') return identifier(node, () => PLACEHOLDERS.phoneNumberId);
    if (key === 'id') return scrubId(node, parent);
    if (key === 'waba_id') return identifiers.get(node) ?? counted(node, 'otherId');
    if (key === 'message_id' || key === 'original_message_id') return counted(node, 'wamid');
    if (key === 'message_template_id') return String(templateId(node));
    if (OTHER_ID_KEYS.has(key)) return counted(node, 'otherId');
    if ((key === 'name' || key === 'username') && parent.key === 'profile') {
      return text(node, 'name');
    }
    // A business's own username, as in `business_username_updates`.
    if (key === 'username') return counted(node, 'token');
    if (NAME_KEYS.has(key)) return text(node, 'name');
    if (key === 'requested_verified_name' || key === 'verified_name')
      return PLACEHOLDERS.verifiedName;
    if (key === 'email') return counted(node, 'email');
    if (key === 'birthday') return PLACEHOLDERS.birthday;
    if (key === 'url') return counted(node, MEDIA_KEYS.has(parent.key ?? '') ? 'mediaUrl' : 'url');
    if (URL_KEYS.has(key)) return counted(node, 'url');
    if (TOKEN_KEYS.has(key)) return counted(node, 'token');
    if (key === 'response_json') return scrubResponseJson(node);
    if (TEXT_KEYS.has(key)) return text(node, 'text');
    if (TEXT_UNDER[key]?.has(parent.key ?? '')) return text(node, 'text');
    return node;
  };

  const scrubId = (node: string, parent: ParentInfo): string => {
    if (parent.keys.includes('changes')) {
      return identifier(node, () => PLACEHOLDERS.businessAccountId);
    }
    if (MEDIA_KEYS.has(parent.key ?? '')) return counted(node, 'mediaId');
    if (/^\d+$/.test(node)) return identifiers.get(node) ?? counted(node, 'otherId');
    return counted(node, 'token');
  };

  const templateId = (node: string | number): string | number => {
    const original = String(node);
    let placeholder = templateIds.get(original);
    if (placeholder === undefined) {
      placeholder = PLACEHOLDERS.templateId(templateIds.size + 1);
      templateIds.set(original, placeholder);
      identifiers.set(original, String(placeholder));
    }
    return typeof node === 'number' ? placeholder : String(placeholder);
  };

  const scrubResponseJson = (node: string): string => {
    let answers: unknown;
    try {
      answers = JSON.parse(node);
    } catch {
      return text(node, 'text');
    }
    const leaves = (answer: unknown, key: string | undefined): unknown => {
      if (typeof answer === 'string') {
        return key === 'flow_token' ? counted(answer, 'token') : text(answer, 'text');
      }
      if (typeof answer === 'number') return 0;
      if (Array.isArray(answer)) return answer.map((item) => leaves(item, key));
      if (typeof answer === 'object' && answer !== null) {
        return Object.fromEntries(Object.entries(answer).map(([k, v]) => [k, leaves(v, k)]));
      }
      return answer;
    };
    return JSON.stringify(leaves(answers, undefined));
  };

  /** A vCard for a contact that has been scrubbed: its placeholder name and numbers. */
  const contactCard = (contact: Readonly<Record<string, unknown>>): string => {
    const names: Readonly<Record<string, unknown>> = isRecord(contact.name) ? contact.name : {};
    const name =
      [names.formatted_name, names.first_name].find(
        (candidate): candidate is string => typeof candidate === 'string' && candidate !== '',
      ) ?? PLACEHOLDERS.name(1);
    const phones = Array.isArray(contact.phones) ? (contact.phones as unknown[]) : [];
    const numbers = phones.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const number = typeof entry.phone === 'string' ? entry.phone : entry.wa_id;
      return typeof number === 'string' && number !== '' ? [number] : [];
    });
    return PLACEHOLDERS.vcard(name, numbers);
  };

  const rebuild = (node: unknown, key: string | undefined, parent: ParentInfo): unknown => {
    if (typeof node === 'string') return scrubString(node, key, parent);
    if (typeof node === 'number') {
      if (key === 'latitude' || key === 'longitude') return PLACEHOLDERS.coordinate;
      if (key === 'message_template_id') return templateId(node);
      return node;
    }
    if (Array.isArray(node)) return node.map((item) => rebuild(item, key, parent));
    if (typeof node === 'object' && node !== null) {
      const info: ParentInfo = { key, keys: Object.keys(node) };
      const rebuilt = Object.fromEntries(
        Object.entries(node).map(([k, v]) => [k, rebuild(v, k, info)]),
      );
      if (typeof rebuilt.vcard === 'string') rebuilt.vcard = contactCard(rebuilt);
      return rebuilt;
    }
    return node;
  };
  const first = rebuild(value, undefined, { key: undefined, keys: [] });

  // Identifiers can also sit inside other strings, such as an error's details. They are
  // replaced only where they stand alone, never inside a longer word or number.
  const inside = [...identifiers.keys()]
    .filter((original) => original.length >= MIN_SUBSTRING_LENGTH)
    .sort((a, b) => b.length - a.length);
  const pattern =
    inside.length === 0
      ? undefined
      : new RegExp(`(?<![A-Za-z0-9])(?:${inside.map(escapeRegExp).join('|')})(?![A-Za-z0-9])`, 'g');
  const replaceInside = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const tokenFree = node.replace(ACCESS_TOKEN_PATTERN, PLACEHOLDERS.accessToken);
      return pattern ? tokenFree.replace(pattern, (m) => identifiers.get(m) ?? m) : tokenFree;
    }
    if (Array.isArray(node)) return node.map(replaceInside);
    if (typeof node === 'object' && node !== null) {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, replaceInside(v)]));
    }
    return node;
  };
  return replaceInside(first) as T;
}

/** The object a value sits in: the key it sits under, and its keys. */
interface ParentInfo {
  readonly key: string | undefined;
  readonly keys: ReadonlyArray<string>;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}
