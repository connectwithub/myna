import { createHash } from 'node:crypto';
import { type MessagesChangeValue, MynaError, type WebhookPayload } from '@mynakit/cloud-api';
import type { WebhookEventName } from '../../events/types.js';
import type { BuildInput } from '../types.js';

/**
 * What every builder needs from the simulator: the business it speaks for, the
 * default user, the clock and the id sequences.
 */
export interface BuildContext {
  /** `entry.id`. */
  readonly businessAccountId: string;
  /** `metadata.phone_number_id`. */
  readonly phoneNumberId: string;
  /** `metadata.display_phone_number`, digits only. */
  readonly displayPhoneNumber: string;
  /** The default sender of messages and recipient of statuses, digits only. */
  readonly user: string;
  /** The default sender's profile name. */
  readonly profileName: string;
  /** The simulator's clock. */
  now(): Date;
  /** The next `wamid.` id of this simulator. */
  nextMessageId(): string;
  /** The next inbound media id of this simulator. */
  nextMediaId(): string;
}

/** Builds the payload of one event name from its input. */
export type Builder<N extends WebhookEventName> = (
  context: BuildContext,
  input: BuildInput[N],
) => WebhookPayload;

/** A builder for every name of a family of events. */
export type Builders<N extends WebhookEventName> = { readonly [K in N]: Builder<K> };

/** When something happened, in any form the builder inputs accept. */
export type TimeInput = Date | number | string;

/** `{ [key]: value }`, or `{}` when `value` is `undefined`, for spreading into wire objects. */
export function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/**
 * Unix seconds as items carry them: a string. A string input is kept as given;
 * a `Date` or a number of seconds is converted. Default: `now()`.
 */
export function itemTimestamp(time: TimeInput | undefined, context: BuildContext): string {
  if (typeof time === 'string') return time;
  return String(seconds(time ?? context.now()));
}

/** Unix seconds as `entry.time` and a few field values carry them: a number. Default: `now()`. */
export function numericTime(time: TimeInput | undefined, context: BuildContext): number {
  if (typeof time === 'string') {
    const parsed = Number(time);
    if (time.trim() === '' || !Number.isFinite(parsed)) {
      throw new MynaError('A time must be a Date or Unix seconds', { retryable: false });
    }
    return Math.floor(parsed);
  }
  return seconds(time ?? context.now());
}

function seconds(time: Date | number): number {
  const value = typeof time === 'number' ? time : time.getTime() / 1000;
  if (!Number.isFinite(value)) {
    throw new MynaError('A time must be a valid Date or Unix seconds', { retryable: false });
  }
  return Math.floor(value);
}

/**
 * A payload with one entry for the simulator's business account and one change.
 * `time` is set only for the fields whose entries carry one; `messages` changes
 * have none.
 */
export function envelope(
  context: BuildContext,
  field: string,
  value: unknown,
  time?: number,
): WebhookPayload {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: context.businessAccountId,
        ...optional('time', time),
        changes: [{ value, field }],
      },
    ],
  };
}

/** The `value` of a `messages` change: the product, the business number, then `rest`. */
export function messagesValue(
  context: BuildContext,
  rest: Omit<MessagesChangeValue, 'messaging_product' | 'metadata'>,
): MessagesChangeValue {
  return {
    messaging_product: 'whatsapp',
    metadata: {
      display_phone_number: context.displayPhoneNumber,
      phone_number_id: context.phoneNumberId,
    },
    ...rest,
  };
}

/**
 * A sample business-scoped user id for a user's phone number: `US.` and 20
 * digits derived from the number, so one user has the same id in every payload.
 */
export function sampleUserId(phone: string): string {
  return `US.${digits(`user:${phone}`)}`;
}

/**
 * A sample parent business-scoped user id derived from `seed`: `US.ENT.` and
 * 20 digits.
 */
export function sampleParentUserId(seed: string): string {
  return `US.ENT.${digits(`parent:${seed}`)}`;
}

/** 20 decimal digits derived from `seed`. */
function digits(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 16);
  return BigInt(`0x${hex}`).toString().padStart(20, '0');
}

/**
 * A user's ids as a payload names them: the phone number, the business-scoped
 * user id and the parent one, each `undefined` when left out.
 */
export interface UserIds {
  readonly phone: string | undefined;
  readonly userId: string | undefined;
  readonly parentUserId: string | undefined;
}

/**
 * The ids of a user from builder inputs: `phone` (`null` to leave the number
 * out), `userId` (`null` to leave the business-scoped user id out) and
 * `parentUserId`. The user id defaults to the sample one of the phone number
 * the payload names, or of the simulator's `user` when it names none. With
 * `phoneOnly`, a user named by phone number gets no default user id.
 *
 * @throws {MynaError} when both `phone` and `userId` are `null`: Meta always
 *   names the user by one of them.
 */
export function userIds(
  context: BuildContext,
  input: {
    readonly phone: string | null | undefined;
    readonly userId: string | null | undefined;
    readonly parentUserId: string | undefined;
  },
  phoneOnly = false,
): UserIds {
  const number = input.phone ?? context.user;
  const phone = input.phone === null ? undefined : number;
  const sample = phoneOnly && phone !== undefined ? undefined : sampleUserId(number);
  const ids = {
    phone,
    userId: input.userId === null ? undefined : (input.userId ?? sample),
    parentUserId: input.parentUserId,
  };
  if (ids.phone === undefined && ids.userId === undefined) {
    throw new MynaError(
      'A user needs a phone number or a business-scoped user id; both cannot be null',
      { retryable: false },
    );
  }
  return ids;
}

/** A stable, opaque base64url string derived from `seed`, `length` characters long. */
export function opaque(seed: string, length: number): string {
  return createHash('sha256').update(seed).digest('base64url').slice(0, length);
}
