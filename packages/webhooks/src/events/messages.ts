import type { InboundMessage } from '@mynakit/cloud-api';
import { type ChangeContext, eventBase, fromUnixSeconds } from './base.js';
import { messageKey } from './keys.js';
import { messageEventName } from './names.js';
import type { MessageEvent } from './types.js';

/**
 * The event for one inbound message: its name, key and base fields, the message
 * as Meta sent it, and the fields of its kind.
 */
export function messageEvent(message: InboundMessage, change: ChangeContext): MessageEvent {
  const name = messageEventName(message);
  const base = eventBase(change, name, messageKey(message.id), fromUnixSeconds(message.timestamp));
  // The sender, reply, referral and per-kind fields are not derived yet.
  return { ...base, message } as unknown as MessageEvent;
}
