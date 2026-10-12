import { DELIVERY_STATUSES, type InboundMessage } from '@mynakit/cloud-api';
import type { EventGroup, MessageEvent, StatusEvent, WebhookEventName } from './types.js';

/**
 * Every event name, in the order of Myna's event table: the message kinds, the
 * statuses, `platform.error`, the template, account and phone number updates,
 * `change.unknown` and `user.preference`.
 */
export const WEBHOOK_EVENT_NAMES = [
  'message.text',
  'message.image',
  'message.video',
  'message.audio',
  'message.document',
  'message.sticker',
  'message.reaction',
  'message.location',
  'message.contacts',
  'message.button',
  'message.button_reply',
  'message.list_reply',
  'message.flow_reply',
  'message.order',
  'message.system',
  'message.edit',
  'message.revoke',
  'message.unsupported',
  'message.unknown',
  'status.sent',
  'status.delivered',
  'status.read',
  'status.played',
  'status.failed',
  'status.deleted',
  'status.unknown',
  'platform.error',
  'template.status',
  'template.quality',
  'template.category',
  'account.update',
  'phone_number.quality',
  'phone_number.name',
  'phone_number.username',
  'change.unknown',
  'user.preference',
] as const;

/** Every group, in the order its first event appears in {@link WEBHOOK_EVENT_NAMES}. */
export const EVENT_GROUPS: ReadonlyArray<EventGroup> = [
  'message',
  'status',
  'platform',
  'template',
  'account',
  'phone_number',
  'change',
  'user',
];

/** The group an event name belongs to: the part before the dot. */
export function groupOf(name: WebhookEventName): EventGroup {
  return name.slice(0, name.indexOf('.')) as EventGroup;
}

/** True when `value` is one of {@link WEBHOOK_EVENT_NAMES}. */
export function isWebhookEventName(value: unknown): value is WebhookEventName {
  return (WEBHOOK_EVENT_NAMES as ReadonlyArray<unknown>).includes(value);
}

/** Message types whose event name is `message.` and the type itself. */
const DIRECT_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'text',
  'image',
  'video',
  'audio',
  'document',
  'sticker',
  'reaction',
  'location',
  'contacts',
  'button',
  'order',
  'system',
  'unsupported',
  'edit',
  'revoke',
]);

/**
 * The event name of an inbound message. Interactive replies are named by their
 * reply type; an `nfm_reply` is a flow reply only when its `name` is `flow` or
 * absent. Anything else is `message.unknown`.
 */
export function messageEventName(message: InboundMessage): MessageEvent['name'] {
  if (DIRECT_MESSAGE_TYPES.has(message.type))
    return `message.${message.type}` as MessageEvent['name'];
  if (message.type !== 'interactive') return 'message.unknown';
  const reply = (message as Extract<InboundMessage, { type: 'interactive' }>).interactive;
  switch (reply.type) {
    case 'button_reply':
      return 'message.button_reply';
    case 'list_reply':
      return 'message.list_reply';
    case 'nfm_reply': {
      const name = (reply as Extract<typeof reply, { type: 'nfm_reply' }>).nfm_reply.name;
      return name === undefined || name === 'flow' ? 'message.flow_reply' : 'message.unknown';
    }
    default:
      return 'message.unknown';
  }
}

/** The event name of a status: `status.` and the status when Meta documents it, else `status.unknown`. */
export function statusEventName(status: string): StatusEvent['name'] {
  return (DELIVERY_STATUSES as ReadonlyArray<string>).includes(status)
    ? (`status.${status}` as StatusEvent['name'])
    : 'status.unknown';
}
