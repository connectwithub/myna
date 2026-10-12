import type { InboundMessage, InboundMessageType } from '@mynakit/cloud-api';
import { type ChangeContext, eventBase, fromUnixSeconds } from './base.js';
import { classifyWebhookError } from './errors.js';
import { contactFor, identityChangeOf, userOf } from './identity.js';
import { messageKey } from './keys.js';
import { messageEventName } from './names.js';
import type { MessageEvent } from './types.js';

/** The message Meta sent with `type` equal to `T`. */
type Wire<T extends InboundMessageType> = Extract<InboundMessage, { type: T }>;

/** The replies an `interactive` message can hold that Myna types. */
type ReplyType = 'button_reply' | 'list_reply' | 'nfm_reply';

/** An `interactive` message whose reply is of type `R`. */
type Replied<R extends ReplyType> = Wire<'interactive'> & {
  interactive: Extract<Wire<'interactive'>['interactive'], { type: R }>;
};

function isType<T extends InboundMessageType>(
  message: InboundMessage,
  type: T,
): message is Wire<T> {
  return message.type === type;
}

function isReply<R extends ReplyType>(
  message: Wire<'interactive'>,
  type: R,
): message is Replied<R> {
  return message.interactive.type === type;
}

/** The base fields and the fields every message event has, for the event called `name`. */
function shared<N extends MessageEvent['name']>(
  name: N,
  message: InboundMessage,
  change: ChangeContext,
) {
  const contact = contactFor(change.contacts, message.from, message.from_user_id);
  const ids = {
    userId: message.from_user_id,
    parentUserId: message.from_parent_user_id,
    phone: message.from,
  };
  return {
    ...eventBase(change, name, messageKey(message.id), fromUnixSeconds(message.timestamp)),
    messageId: message.id,
    from: message.from,
    fromUserId: message.from_user_id,
    contact,
    user: userOf(ids, contact),
    replyTo: message.context?.id,
    referral: message.referral,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What a flow completion's `response_json` holds, when it is a JSON object. */
function parseFlowResponse(json: string): {
  response: Readonly<Record<string, unknown>> | undefined;
  flowToken: string | undefined;
} {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { response: undefined, flowToken: undefined };
  }
  if (!isRecord(value)) return { response: undefined, flowToken: undefined };
  const token = value.flow_token;
  return { response: value, flowToken: typeof token === 'string' ? token : undefined };
}

/**
 * The event for one inbound message: its name, key and base fields, the sender
 * and reply fields, the message as Meta sent it, and the fields of its kind.
 *
 * - `occurredAt` is the message's own `timestamp`.
 * - `from` is the sender's phone number and `fromUserId` their business-scoped
 *   user id; Meta leaves the number out for a user with a username whose number
 *   it cannot share.
 * - `contact` is the `value.contacts` entry whose `wa_id` equals `from` or whose
 *   `user_id` equals `fromUserId`, else the only entry (unless its `user_id`
 *   names someone else), else `undefined`.
 * - `user` is the sender, business-scoped user id first: each id the message
 *   leaves out is taken from `contact`, and so are the username and the
 *   profile name.
 * - A system message reporting a number change (`user_changed_number` or
 *   `user_changed_user_id`) has `identityChange`, the ids before and after.
 * - `replyTo` is `context.id` and `referral` is the Click to WhatsApp ad object,
 *   on any kind.
 * - A reaction without an `emoji` (or with an empty one) has `emoji: undefined`:
 *   the user removed it. `voice` and `animated` are `false` when Meta leaves
 *   them out.
 * - A flow completion has `response_json` parsed into `response`, and
 *   `flowToken` taken from it; a `response_json` that is not a JSON object leaves
 *   both `undefined` and the event is still produced.
 * - An `unsupported` message has Meta's `errors`, classified.
 * - An interactive reply Myna does not model, and a flow completion whose
 *   `nfm_reply.name` is neither `flow` nor absent (an address message, say), are
 *   `message.unknown`, with `type` set to the reply type.
 *
 * Meta's reference says edits are, for now, delivered as `unsupported` messages
 * instead of `edit` ones, so expect `message.unsupported` where you would expect
 * `message.edit` until Meta restores them.
 */
export function messageEvent(message: InboundMessage, change: ChangeContext): MessageEvent {
  if (isType(message, 'text')) {
    return { ...shared('message.text', message, change), message, text: message.text.body };
  }
  if (isType(message, 'image')) {
    return {
      ...shared('message.image', message, change),
      message,
      mediaId: message.image.id,
      caption: message.image.caption,
    };
  }
  if (isType(message, 'video')) {
    return {
      ...shared('message.video', message, change),
      message,
      mediaId: message.video.id,
      caption: message.video.caption,
    };
  }
  if (isType(message, 'audio')) {
    return {
      ...shared('message.audio', message, change),
      message,
      mediaId: message.audio.id,
      voice: message.audio.voice ?? false,
    };
  }
  if (isType(message, 'document')) {
    return {
      ...shared('message.document', message, change),
      message,
      mediaId: message.document.id,
      caption: message.document.caption,
      filename: message.document.filename,
    };
  }
  if (isType(message, 'sticker')) {
    return {
      ...shared('message.sticker', message, change),
      message,
      mediaId: message.sticker.id,
      animated: message.sticker.animated ?? false,
    };
  }
  if (isType(message, 'reaction')) {
    const { emoji } = message.reaction;
    return {
      ...shared('message.reaction', message, change),
      message,
      targetMessageId: message.reaction.message_id,
      emoji: emoji === '' ? undefined : emoji,
    };
  }
  if (isType(message, 'location')) {
    return {
      ...shared('message.location', message, change),
      message,
      latitude: message.location.latitude,
      longitude: message.location.longitude,
    };
  }
  if (isType(message, 'contacts')) {
    return { ...shared('message.contacts', message, change), message };
  }
  if (isType(message, 'button')) {
    return {
      ...shared('message.button', message, change),
      message,
      payload: message.button.payload,
      text: message.button.text,
    };
  }
  if (isType(message, 'interactive')) return interactiveEvent(message, change);
  if (isType(message, 'order')) return { ...shared('message.order', message, change), message };
  if (isType(message, 'system')) {
    const identityChange = identityChangeOf(message);
    return { ...shared('message.system', message, change), message, identityChange };
  }
  if (isType(message, 'edit')) {
    return {
      ...shared('message.edit', message, change),
      message,
      originalMessageId: message.edit.original_message_id,
    };
  }
  if (isType(message, 'revoke')) {
    return {
      ...shared('message.revoke', message, change),
      message,
      originalMessageId: message.revoke.original_message_id,
    };
  }
  if (isType(message, 'unsupported')) {
    return {
      ...shared('message.unsupported', message, change),
      message,
      errors: (message.errors ?? []).map(classifyWebhookError),
      unsupportedType: message.unsupported?.type,
    };
  }
  return unknownEvent(message, message.type, change);
}

/** The event for an `interactive` message: a button or list reply, a flow completion, or an unknown reply. */
function interactiveEvent(message: Wire<'interactive'>, change: ChangeContext): MessageEvent {
  if (isReply(message, 'button_reply')) {
    const { id, title } = message.interactive.button_reply;
    return {
      ...shared('message.button_reply', message, change),
      message,
      buttonId: id,
      title,
    };
  }
  if (isReply(message, 'list_reply')) {
    const { id, title, description } = message.interactive.list_reply;
    return {
      ...shared('message.list_reply', message, change),
      message,
      rowId: id,
      title,
      description,
    };
  }
  if (isReply(message, 'nfm_reply') && messageEventName(message) === 'message.flow_reply') {
    return {
      ...shared('message.flow_reply', message, change),
      message,
      ...parseFlowResponse(message.interactive.nfm_reply.response_json),
    };
  }
  return unknownEvent(message, message.interactive.type, change);
}

/** The event for a message Myna does not model; `type` is what Meta sent, or the reply type. */
function unknownEvent(
  message: InboundMessage,
  type: string,
  change: ChangeContext,
): MessageEvent<'unknown'> {
  return { ...shared('message.unknown', message, change), message, type };
}
