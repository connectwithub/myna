import type { InboundContact } from '@mynakit/cloud-api';
import type { EventBase, WebhookEventName } from './types.js';

/** What every event from one change shares, gathered once by `toWebhookEvents`. */
export interface ChangeContext {
  /** The change's `field`. */
  readonly field: string;
  /** `entry.id`. */
  readonly wabaId: string;
  /** `entry.time`, in Unix seconds, when the entry has one. */
  readonly time: number | undefined;
  /** `value.metadata.phone_number_id`, on the fields that carry metadata. */
  readonly phoneNumberId: string | undefined;
  /** `value.metadata.display_phone_number`, on the fields that carry metadata. */
  readonly displayPhoneNumber: string | undefined;
  /** The valid entries of `value.contacts`, for matching a message to its sender. */
  readonly contacts: ReadonlyArray<InboundContact>;
}

/**
 * A `Date` from Unix seconds, given as a number or as the string Meta puts in
 * items. `undefined` when the value is absent or not a finite number.
 */
export function fromUnixSeconds(value: string | number | undefined): Date | undefined {
  if (value === undefined || value === '') return undefined;
  const seconds = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(seconds) ? new Date(seconds * 1000) : undefined;
}

/** The base fields of an event, with its name and key. */
export function eventBase<N extends WebhookEventName>(
  change: ChangeContext,
  name: N,
  key: string | undefined,
  occurredAt: Date | undefined,
): EventBase & { readonly name: N } {
  return {
    name,
    key,
    field: change.field,
    wabaId: change.wabaId,
    phoneNumberId: change.phoneNumberId,
    displayPhoneNumber: change.displayPhoneNumber,
    occurredAt,
  };
}
