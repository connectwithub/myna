import { createHash } from 'node:crypto';
import {
  type InboundContact,
  type InboundMessage,
  MynaError,
  type Referral,
  type WebhookPayload,
} from '@mynakit/cloud-api';
import type { BuildInput } from '../types.js';
import {
  type BuildContext,
  type Builders,
  envelope,
  itemTimestamp,
  messagesValue,
  opaque,
  optional,
  sampleParentUserId,
  sampleUserId,
  type UserIds,
  userIds,
} from './context.js';
import { webhookError } from './errors.js';

/** The message event names. */
type MessageName = Extract<keyof BuildInput, `message.${string}`>;

/** Fields every message builder accepts. */
type MessageFields = Pick<
  BuildInput['message.text'],
  | 'id'
  | 'from'
  | 'fromUserId'
  | 'parentUserId'
  | 'username'
  | 'profileName'
  | 'timestamp'
  | 'replyTo'
  | 'referral'
  | 'forwarded'
>;

/** Fields every media message builder accepts. */
type MediaFields = Pick<BuildInput['message.image'], 'mediaId' | 'mimeType'>;

/** How one kind of message differs from the common shape. */
interface Shape {
  /** Reply to a business message by default, as taps on buttons, lists and flows do. */
  readonly reply?: boolean;
  /** List the sender in `value.contacts`. System messages do not. Default `true`. */
  readonly contact?: boolean;
}

/** The number a simulated identity change system message moves the user to. */
const NEW_NUMBER = '15550003333';

/** Where downloads of inbound media point. Media URLs need the access token and expire in minutes. */
const MEDIA_URL = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=';

/** The ids a message names its sender by. */
function sender(context: BuildContext, input: MessageFields): UserIds {
  return userIds(context, {
    phone: input.from,
    userId: input.fromUserId,
    parentUserId: input.parentUserId,
  });
}

/**
 * One inbound message of `type` with its `body` fields, in a `messages` change
 * that lists the sender in `contacts`. The sender is named by phone number and
 * business-scoped user id, as Meta does; with `from: null` by the user id
 * alone, as for a user with a username whose phone number Meta cannot share.
 */
function inbound(
  context: BuildContext,
  input: MessageFields,
  type: string,
  body: Readonly<Record<string, unknown>>,
  shape: Shape = {},
): WebhookPayload {
  const { phone, userId, parentUserId } = sender(context, input);
  const id = input.id ?? context.nextMessageId();
  const replyTo = input.replyTo ?? (shape.reply === true ? context.nextMessageId() : undefined);
  const messageContext =
    replyTo !== undefined || input.forwarded === true
      ? {
          ...optional('from', replyTo === undefined ? undefined : context.displayPhoneNumber),
          ...optional('id', replyTo),
          ...optional('forwarded', input.forwarded === true ? true : undefined),
        }
      : undefined;
  const message = {
    ...optional('context', messageContext),
    ...optional('from', phone),
    ...optional('from_user_id', userId),
    ...optional('from_parent_user_id', parentUserId),
    id,
    timestamp: itemTimestamp(input.timestamp, context),
    type,
    ...body,
    ...optional('referral', referral(input.referral, id)),
  } as InboundMessage;
  const contacts: InboundContact[] | undefined =
    shape.contact === false
      ? undefined
      : [
          {
            profile: {
              name: input.profileName ?? context.profileName,
              ...optional('username', input.username),
            },
            ...optional('wa_id', phone),
            ...optional('user_id', userId),
            ...optional('parent_user_id', parentUserId),
          },
        ];
  return envelope(
    context,
    'messages',
    messagesValue(context, { ...optional('contacts', contacts), messages: [message] }),
  );
}

/**
 * The `system` object of a simulated identity change. The sender moves to a
 * new phone number, which gives them a new business-scoped user id (and a new
 * parent one) derived from it; the ids they had go in the `previous_` fields.
 */
function identityChange(
  context: BuildContext,
  input: BuildInput['message.system'],
): Record<string, unknown> {
  const type = input.systemType ?? 'user_changed_number';
  const before = sender(context, input);
  const oldNumber = input.from ?? context.user;
  const newNumber = oldNumber === NEW_NUMBER ? '15550004444' : NEW_NUMBER;
  const userId =
    before.userId === undefined ? undefined : changed(before.userId, sampleUserId, newNumber);
  const parentUserId =
    before.parentUserId === undefined
      ? undefined
      : changed(before.parentUserId, sampleParentUserId, userId ?? newNumber);
  if (type === 'user_changed_number') {
    return {
      body: `User ${input.profileName ?? context.profileName} changed from ${oldNumber} to ${newNumber}`,
      wa_id: newNumber,
      ...optional('user_id', userId),
      ...optional('previous_user_id', before.userId),
      ...optional('parent_user_id', parentUserId),
      ...optional('previous_parent_user_id', before.parentUserId),
      type,
    };
  }
  if (before.userId === undefined || userId === undefined) {
    throw new MynaError('A user_changed_user_id system message needs a fromUserId, not null', {
      retryable: false,
    });
  }
  return {
    body: `User changed from ${before.userId} to ${userId}`,
    user_id: userId,
    previous_user_id: before.userId,
    ...optional('parent_user_id', parentUserId),
    ...optional('previous_parent_user_id', before.parentUserId),
    type,
  };
}

/** `derive(seed)`, or a variant of it when that equals `previous`, so an id always changes. */
function changed(previous: string, derive: (seed: string) => string, seed: string): string {
  let next = derive(seed);
  for (let attempt = 1; next === previous; attempt += 1) next = derive(`${seed}#${attempt}`);
  return next;
}

/** A Click to WhatsApp ad referral: a sample one for `true`, with any given fields over it. */
function referral(input: MessageFields['referral'], messageId: string): Referral | undefined {
  if (input === undefined) return undefined;
  return {
    source_url: 'https://fb.me/sample-ad',
    source_id: '120000000000001',
    source_type: 'ad',
    body: 'Fresh flowers, delivered today',
    headline: 'Chat with us',
    media_type: 'image',
    image_url: 'https://scontent.xx.fbcdn.net/v/sample-ad.jpg',
    ctwa_clid: `ARA${opaque(`click:${messageId}`, 40)}`,
    welcome_message: { text: 'Hi! How can we help?' },
    ...(input === true ? {} : input),
  };
}

/** A media object: optional text fields first, then type, hash, id and download URL. */
function media(
  context: BuildContext,
  input: MediaFields,
  mimeType: string,
  fields: Readonly<Record<string, unknown>> = {},
  flags: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  const id = input.mediaId ?? context.nextMediaId();
  return {
    ...fields,
    mime_type: input.mimeType ?? mimeType,
    sha256: createHash('sha256').update(`media:${id}`).digest('base64'),
    id,
    url: `${MEDIA_URL}${id}`,
    ...flags,
  };
}

/** One builder per message event name. */
export const messageBuilders: Builders<MessageName> = {
  'message.text': (context, input) =>
    inbound(context, input, 'text', {
      text: { body: input.body ?? 'Hello! Is this still available?' },
    }),

  'message.image': (context, input) =>
    inbound(context, input, 'image', {
      image: media(context, input, 'image/jpeg', optional('caption', input.caption)),
    }),

  'message.video': (context, input) =>
    inbound(context, input, 'video', {
      video: media(context, input, 'video/mp4', optional('caption', input.caption)),
    }),

  'message.audio': (context, input) =>
    inbound(context, input, 'audio', {
      audio: media(context, input, 'audio/ogg; codecs=opus', {}, { voice: input.voice ?? true }),
    }),

  'message.document': (context, input) =>
    inbound(context, input, 'document', {
      document: media(context, input, 'application/pdf', {
        ...optional('caption', input.caption),
        filename: input.filename ?? 'invoice.pdf',
      }),
    }),

  'message.sticker': (context, input) =>
    inbound(context, input, 'sticker', {
      sticker: media(context, input, 'image/webp', {}, { animated: input.animated ?? false }),
    }),

  'message.reaction': (context, input) =>
    inbound(context, input, 'reaction', {
      reaction: {
        message_id: input.targetMessageId ?? context.nextMessageId(),
        ...optional('emoji', input.emoji === null ? undefined : (input.emoji ?? '\u{1F44D}')),
      },
    }),

  'message.location': (context, input) =>
    inbound(context, input, 'location', {
      location: {
        ...optional('address', input.address),
        latitude: input.latitude ?? 51.50809,
        longitude: input.longitude ?? -0.12804,
        ...optional('name', input.name),
      },
    }),

  'message.contacts': (context, input) =>
    inbound(context, input, 'contacts', {
      contacts: input.contacts ?? [
        {
          name: { first_name: 'Ada', last_name: 'Lovelace', formatted_name: 'Ada Lovelace' },
          phones: [{ phone: '+1 555-000-2222', wa_id: '15550002222', type: 'MOBILE' }],
        },
      ],
    }),

  'message.button': (context, input) =>
    inbound(
      context,
      input,
      'button',
      { button: { payload: input.payload ?? 'yes', text: input.text ?? 'Yes, confirm' } },
      { reply: true },
    ),

  'message.button_reply': (context, input) =>
    inbound(
      context,
      input,
      'interactive',
      {
        interactive: {
          type: 'button_reply',
          button_reply: { id: input.buttonId ?? 'confirm', title: input.title ?? 'Confirm' },
        },
      },
      { reply: true },
    ),

  'message.list_reply': (context, input) =>
    inbound(
      context,
      input,
      'interactive',
      {
        interactive: {
          type: 'list_reply',
          list_reply: {
            id: input.rowId ?? 'standard',
            title: input.title ?? 'Standard delivery',
            description: input.description ?? '3 to 5 working days',
          },
        },
      },
      { reply: true },
    ),

  'message.flow_reply': (context, input) => {
    const flowToken = input.flowToken ?? `flow-token-${opaque(context.nextMessageId(), 12)}`;
    const answers = input.response ?? { rating: '5', comment: 'Quick and easy' };
    return inbound(
      context,
      input,
      'interactive',
      {
        interactive: {
          type: 'nfm_reply',
          nfm_reply: {
            name: 'flow',
            body: 'Sent',
            response_json: JSON.stringify({ flow_token: flowToken, ...answers }),
          },
        },
      },
      { reply: true },
    );
  },

  'message.order': (context, input) =>
    inbound(context, input, 'order', {
      order: input.order ?? {
        catalog_id: '600000000000001',
        text: 'Two of these, please',
        product_items: [
          { product_retailer_id: 'sku-rose-12', quantity: 2, item_price: 24.5, currency: 'USD' },
        ],
      },
    }),

  'message.system': (context, input) =>
    inbound(
      context,
      input,
      'system',
      { system: input.system ?? identityChange(context, input) },
      { contact: false },
    ),

  'message.edit': (context, input) =>
    inbound(context, input, 'edit', {
      edit: {
        original_message_id: input.originalMessageId ?? context.nextMessageId(),
        message: input.message ?? {
          type: 'text',
          text: { body: 'Is this still available in blue?' },
        },
      },
    }),

  'message.revoke': (context, input) =>
    inbound(context, input, 'revoke', {
      revoke: { original_message_id: input.originalMessageId ?? context.nextMessageId() },
    }),

  'message.unsupported': (context, input) =>
    inbound(context, input, 'unsupported', {
      errors: [webhookError(input, 131051)],
      unsupported: { type: input.unsupportedType ?? 'poll_update' },
    }),

  'message.unknown': (context, input) =>
    inbound(context, input, input.type ?? 'request_welcome', { ...input.fields }),
};
