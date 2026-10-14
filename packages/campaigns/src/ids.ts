/**
 * Ids, keys and the strings built from them: send and enqueuer job ids, the
 * callback data every campaign send carries, bucket keys and Redis keys.
 *
 * Campaign and tenant ids match `[A-Za-z0-9_-]{1,64}` and recipient keys match
 * `[A-Za-z0-9._@+=-]{1,135}`. Neither alphabet has `:`, which BullMQ forbids in
 * job ids, `|`, which separates the parts of every string built here, or any
 * character that has a meaning in a Redis key pattern (`*`, `?`, `[`, `]`, `\`).
 * So a key pattern built from a checked id can only match that id's keys.
 */
import type { SendTarget } from '@mynakit/cloud-api';

/** Campaign ids and tenant ids: letters, digits, `_` and `-`, 1 to 64 characters. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Recipient keys: letters, digits and `.`, `_`, `@`, `+`, `=`, `-`, 1 to 135
 * characters, so a business-scoped user id (at most 131 characters, 135 for a
 * parent BSUID) is a key as it is.
 */
export const RECIPIENT_KEY_PATTERN = /^[A-Za-z0-9._@+=-]{1,135}$/;

/**
 * Words a campaign id cannot be, because the shared Redis keys use them as the
 * segment after the prefix (`{prefix}:scheduled`, `{prefix}:bucket:…`). A
 * campaign with one of these ids would share a key space with them.
 */
export const RESERVED_CAMPAIGN_IDS: ReadonlySet<string> = new Set([
  'active',
  'bucket',
  'message',
  'parked',
  'scheduled',
]);

/** The largest run attempt that fits the callback data budget: ten digits. */
export const MAX_RUN_ATTEMPT = 9_999_999_999;

/** The tag that opens Myna's callback data, so its format can change later. */
export const CALLBACK_DATA_TAG = 'mc1';

/** The longest callback data Myna writes: tag, longest id, ten-digit attempt, longest key. */
export const MAX_CALLBACK_DATA_LENGTH =
  CALLBACK_DATA_TAG.length + 3 + 64 + String(MAX_RUN_ATTEMPT).length + 135;

/** The default prefix of every Redis key Myna's campaign store and bucket write. */
export const DEFAULT_KEY_PREFIX = 'myna:campaigns';

/** A recipient of one run attempt, as callback data and job ids name it. */
export interface RecipientRef {
  /** The campaign id. */
  readonly campaignId: string;
  /** The run attempt the send belongs to, from 1. */
  readonly runAttempt: number;
  /** The recipient key. */
  readonly recipientKey: string;
}

/** True for a valid campaign or tenant id. */
export function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** True for a valid campaign id: a valid id that is not one of {@link RESERVED_CAMPAIGN_IDS}. */
export function isCampaignId(value: unknown): value is string {
  return isId(value) && !RESERVED_CAMPAIGN_IDS.has(value);
}

/** True for a valid recipient key. */
export function isRecipientKey(value: unknown): value is string {
  return typeof value === 'string' && RECIPIENT_KEY_PATTERN.test(value);
}

/** True for a run attempt or pass: an integer from 1 to {@link MAX_RUN_ATTEMPT}. */
export function isCount(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_RUN_ATTEMPT
  );
}

/**
 * The key a recipient gets when it has none: the digits of `to`, so
 * `+15550001234` and `15550001234` are the same recipient, or the
 * business-scoped user id in `recipient`, whole. The two cannot collide: a user
 * id starts with a country code and a period, and a phone key is digits only.
 */
export function defaultRecipientKey(target: SendTarget): string {
  return target.to !== undefined ? target.to.replace(/\D/g, '') : target.recipient;
}

/**
 * Job id of the send job for one recipient of one run attempt:
 * `s|{campaignId}|{runAttempt}|{recipientKey}`.
 *
 * @throws {RangeError} when a part is not valid.
 */
export function sendJobId(ref: RecipientRef): string {
  checkRef(ref);
  return `s|${ref.campaignId}|${ref.runAttempt}|${ref.recipientKey}`;
}

/**
 * Job id of the enqueuer job for one pass of one run attempt:
 * `e|{campaignId}|{runAttempt}|{pass}`.
 *
 * @throws {RangeError} when a part is not valid.
 */
export function enqueueJobId(campaignId: string, runAttempt: number, pass: number): string {
  if (!isCampaignId(campaignId)) throw new RangeError(`Invalid campaign id: ${campaignId}`);
  if (!isCount(runAttempt)) throw new RangeError(`Invalid run attempt: ${runAttempt}`);
  if (!isCount(pass)) throw new RangeError(`Invalid pass: ${pass}`);
  return `e|${campaignId}|${runAttempt}|${pass}`;
}

/**
 * The `biz_opaque_callback_data` of a campaign send:
 * `mc1|{campaignId}|{runAttempt}|{recipientKey}`, at most
 * {@link MAX_CALLBACK_DATA_LENGTH} characters. Meta echoes it in every status of
 * the message, so a status names its recipient even when the send's response
 * never arrived.
 *
 * @throws {RangeError} when a part is not valid.
 */
export function encodeCallbackData(ref: RecipientRef): string {
  checkRef(ref);
  return `${CALLBACK_DATA_TAG}|${ref.campaignId}|${ref.runAttempt}|${ref.recipientKey}`;
}

/**
 * Read callback data written by {@link encodeCallbackData}. Anything else (no
 * value, another application's data, another tag, a wrong number of parts or
 * an invalid part) gives `undefined`.
 */
export function parseCallbackData(value: string | undefined): RecipientRef | undefined {
  if (value === undefined || value.length > MAX_CALLBACK_DATA_LENGTH) return undefined;
  const parts = value.split('|');
  if (parts.length !== 4 || parts[0] !== CALLBACK_DATA_TAG) return undefined;
  const [, campaignId, attempt, recipientKey] = parts;
  if (!isCampaignId(campaignId) || !isRecipientKey(recipientKey)) return undefined;
  if (attempt === undefined || !/^[1-9]\d{0,9}$/.test(attempt)) return undefined;
  const runAttempt = Number(attempt);
  if (!isCount(runAttempt)) return undefined;
  return { campaignId, runAttempt, recipientKey };
}

/** The token bucket of a phone number: `number:{phoneNumberId}`. */
export function numberBucketKey(phoneNumberId: string): string {
  if (!isId(phoneNumberId)) throw new RangeError(`Invalid phone-number id: ${phoneNumberId}`);
  return `number:${phoneNumberId}`;
}

/** The token bucket of a tenant: `tenant:{tenantId}`. */
export function tenantBucketKey(tenantId: string): string {
  if (!isId(tenantId)) throw new RangeError(`Invalid tenant id: ${tenantId}`);
  return `tenant:${tenantId}`;
}

/** Characters a key prefix may hold: no Redis pattern characters, no `|`. */
const PREFIX_PATTERN = /^[A-Za-z0-9_.:{}-]{1,128}$/;

/** The Redis keys of one store or bucket, all under one prefix. */
export interface RedisKeys {
  /** The prefix every key starts with. */
  readonly prefix: string;
  /** Sorted set of scheduled campaign ids, scored by `startAt`. */
  readonly scheduled: string;
  /** Set of the ids of started campaigns that have not finished. */
  readonly active: string;
  /** Statuses parked under a message id that no recipient holds yet. */
  parked(messageId: string): string;
  /** The recipient a message id belongs to. */
  message(messageId: string): string;
  /** A token bucket, by its bucket key (see {@link numberBucketKey}). */
  bucket(bucketKey: string): string;
  /** A key of one campaign: `{prefix}:{campaignId}:{part}:{part}…`. */
  campaign(campaignId: string, ...parts: ReadonlyArray<string | number>): string;
  /** The pattern that matches every key of one campaign, and only those: `{prefix}:{campaignId}:*`. */
  campaignPattern(campaignId: string): string;
}

/**
 * Build the Redis keys under a prefix (default {@link DEFAULT_KEY_PREFIX}).
 * Campaign keys are `{prefix}:{campaignId}:…`; the shared keys are
 * `{prefix}:scheduled`, `{prefix}:active`, `{prefix}:parked:{messageId}`,
 * `{prefix}:message:{messageId}` and `{prefix}:bucket:{bucketKey}`.
 *
 * @throws {RangeError} when the prefix holds a Redis pattern character or `|`,
 *   or, from the builders, when an id is not valid.
 */
export function redisKeys(prefix: string = DEFAULT_KEY_PREFIX): RedisKeys {
  if (!PREFIX_PATTERN.test(prefix)) throw new RangeError(`Invalid key prefix: ${prefix}`);
  const campaignBase = (campaignId: string): string => {
    if (!isCampaignId(campaignId)) throw new RangeError(`Invalid campaign id: ${campaignId}`);
    return `${prefix}:${campaignId}`;
  };
  const messageKey = (kind: string, messageId: string): string => {
    if (messageId === '') throw new RangeError('Empty message id');
    return `${prefix}:${kind}:${messageId}`;
  };
  return {
    prefix,
    scheduled: `${prefix}:scheduled`,
    active: `${prefix}:active`,
    parked: (messageId) => messageKey('parked', messageId),
    message: (messageId) => messageKey('message', messageId),
    bucket: (bucketKey) => {
      if (!/^(number|tenant):[A-Za-z0-9_-]{1,64}$/.test(bucketKey)) {
        throw new RangeError(`Invalid bucket key: ${bucketKey}`);
      }
      return `${prefix}:bucket:${bucketKey}`;
    },
    campaign: (campaignId, ...parts) => [campaignBase(campaignId), ...parts].join(':'),
    campaignPattern: (campaignId) => `${campaignBase(campaignId)}:*`,
  };
}

function checkRef(ref: RecipientRef): void {
  if (!isCampaignId(ref.campaignId)) throw new RangeError(`Invalid campaign id: ${ref.campaignId}`);
  if (!isCount(ref.runAttempt)) throw new RangeError(`Invalid run attempt: ${ref.runAttempt}`);
  if (!isRecipientKey(ref.recipientKey)) {
    throw new RangeError(`Invalid recipient key: ${ref.recipientKey}`);
  }
}
