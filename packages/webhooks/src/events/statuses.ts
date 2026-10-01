import type { MessageStatus } from '@mynakit/cloud-api';
import { type ChangeContext, eventBase, fromUnixSeconds } from './base.js';
import { statusKey } from './keys.js';
import { statusEventName } from './names.js';
import type { StatusEvent } from './types.js';

/**
 * The event for one status update: its name, key and base fields, the status as
 * Meta sent it, and the fields every status event has.
 */
export function statusEvent(status: MessageStatus, change: ChangeContext): StatusEvent {
  const name = statusEventName(status.status);
  const base = eventBase(
    change,
    name,
    statusKey(status.id, status.status),
    fromUnixSeconds(status.timestamp),
  );
  // The recipient, callback data, pricing, conversation and errors are not derived yet.
  return { ...base, update: status } as unknown as StatusEvent;
}
