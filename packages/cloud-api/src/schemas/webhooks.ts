/**
 * Webhook payloads in Meta's wire format. They follow Meta's WhatsApp Cloud API
 * pages "Webhooks" (payload size, retries), the "messages webhook reference"
 * with its per-type pages ("Text messages", "Image messages", "Video messages",
 * "Audio messages", "Document messages", "Sticker messages", "Reaction
 * messages", "Location messages", "Contacts messages", "Button messages",
 * "Interactive messages", "Order messages", "System messages", "Unsupported
 * messages", "Edit messages", "Revoke messages", "Status messages" and "Errors
 * messages"), the webhook references for `message_template_status_update`,
 * `message_template_quality_update`, `template_category_update`,
 * `account_update`, `phone_number_quality_update`, `phone_number_name_update`
 * and `user_preferences`, "Flows Webhooks" for `nfm_reply`, "Business-scoped
 * user IDs" for user ids, usernames and `business_username_updates`, and Graph
 * API "Webhooks: Getting Started" for the envelope.
 *
 * Every object is loose, so fields Meta adds later pass through untouched. A
 * field is required only when Myna relies on it. Messages, interactive replies,
 * statuses and changes are unions on Meta's discriminator (`type`, `status`,
 * `field`); each ends in a branch that takes only values outside the documented
 * set, so a new message type or field arrives as data instead of an error,
 * while a documented one with a broken body is still an error, reported at the
 * path of the broken field. Timestamps are kept as Meta sends them: strings of
 * Unix seconds inside items, a number in `entry.time`.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Unions with a branch for undocumented values
// ---------------------------------------------------------------------------

/**
 * A union discriminated on `key`. A value whose tag is one of `known`'s keys must
 * match that schema, and its issues keep their own paths. Any other value goes
 * to `other`, which therefore only ever sees undocumented tags (or a missing one,
 * which it rejects). Every branch is a loose object without transforms, so the
 * value is returned as received.
 */
function taggedUnion<
  Key extends string,
  Known extends Record<string, z.ZodType>,
  Other extends z.ZodType,
>(
  key: Key,
  known: Known,
  other: Other,
): z.ZodType<
  z.output<Known[keyof Known]> | z.output<Other>,
  z.input<Known[keyof Known]> | z.input<Other>
> {
  return z.unknown().superRefine((value, ctx) => {
    const tag =
      typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)[key]
        : undefined;
    const schema = typeof tag === 'string' && Object.hasOwn(known, tag) ? known[tag] : other;
    const result = schema?.safeParse(value);
    if (result === undefined || result.success) return;
    for (const issue of result.error.issues) {
      ctx.addIssue({ code: 'custom', message: issue.message, path: [...issue.path] });
    }
  }) as never;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * The webhook fields Myna types, in the order of its event table. Any other
 * field (for example `flows`, `history` or `security`) still parses, through the
 * fallback branch of {@link WebhookChangeSchema}.
 *
 * Statuses have no field of their own: they arrive inside `messages`.
 */
export const WEBHOOK_FIELDS = [
  'messages',
  'message_template_status_update',
  'message_template_quality_update',
  'template_category_update',
  'account_update',
  'phone_number_quality_update',
  'phone_number_name_update',
  'business_username_updates',
  'user_preferences',
] as const;

/**
 * A webhook field Myna types.
 *
 * @useDeclaredType
 */
export type WebhookField = (typeof WEBHOOK_FIELDS)[number];

/**
 * The inbound message types Meta documents. A message of any other `type`
 * parses through the fallback branch of {@link InboundMessageSchema}.
 *
 * `edit` and `revoke` are sent only for numbers that also use the WhatsApp
 * Business app.
 */
export const INBOUND_MESSAGE_TYPES = [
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
  'interactive',
  'order',
  'system',
  'unsupported',
  'edit',
  'revoke',
] as const;

/**
 * An inbound message type Meta documents.
 *
 * @useDeclaredType
 */
export type InboundMessageType = (typeof INBOUND_MESSAGE_TYPES)[number];

/**
 * The statuses an outbound message goes through.
 *
 * - `sent`: Meta's servers accepted it for delivery.
 * - `delivered`: it reached the user's device.
 * - `read`: the user opened the chat it is in.
 * - `played`: the user played a voice message for the first time.
 * - `failed`: it could not be sent or delivered; the status carries `errors`.
 * - `deleted`: the user deleted a message that had already been delivered. This
 *   is not a failure, and the message was charged. Meta's current "Status
 *   messages" reference no longer lists it; Myna keeps it so older payloads and
 *   recordings still type-check.
 */
export const DELIVERY_STATUSES = [
  'sent',
  'delivered',
  'read',
  'played',
  'failed',
  'deleted',
] as const;

/**
 * A status Meta documents for outbound messages.
 *
 * @useDeclaredType
 */
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/**
 * How far along each status is. Statuses arrive out of order and more than
 * once, so a status replaces the current one only when it ranks higher (see
 * {@link nextStatus}): a late `sent` never overwrites `read`.
 *
 * `failed` and `deleted` are terminal. They share the top rank, so either one
 * replaces any earlier status, nothing replaces them, and between the two the
 * first to arrive stays.
 */
export const DELIVERY_STATUS_RANK: Readonly<Record<DeliveryStatus, number>> = {
  sent: 1,
  delivered: 2,
  read: 3,
  played: 4,
  failed: 5,
  deleted: 5,
};

function isDeliveryStatus(value: string): value is DeliveryStatus {
  return (DELIVERY_STATUSES as ReadonlyArray<string>).includes(value);
}

/** True for `failed` and `deleted`, the statuses nothing moves a message out of. */
export function isTerminalStatus(status: string): boolean {
  return status === 'failed' || status === 'deleted';
}

/**
 * Fold one incoming status into the current one. A status moves only forward
 * (`sent` < `delivered` < `read` < `played`); `failed` and `deleted` are taken
 * from any earlier status and are never left. An incoming value that is not a
 * {@link DeliveryStatus} leaves the current status as it is.
 *
 * The function is pure, so folding the same statuses in any order gives the same
 * result, except that between `failed` and `deleted` the first one wins.
 *
 * @param current The status recorded so far, or `undefined` before the first one.
 * @param incoming The `status` of a status webhook, as Meta sent it.
 */
export function nextStatus(
  current: DeliveryStatus | undefined,
  incoming: string,
): DeliveryStatus | undefined {
  if (!isDeliveryStatus(incoming)) return current;
  if (current === undefined) return incoming;
  if (isTerminalStatus(current)) return current;
  return DELIVERY_STATUS_RANK[incoming] > DELIVERY_STATUS_RANK[current] ? incoming : current;
}

// ---------------------------------------------------------------------------
// messages webhook reference: shared objects
// ---------------------------------------------------------------------------

/** The business phone number a `messages` change is about. */
export const WebhookMetadataSchema = z.looseObject({
  /** The number's display form. Webhooks send bare digits; never use it as a key. */
  display_phone_number: z.string(),
  /** The phone-number id, as used in send requests. */
  phone_number_id: z.string(),
});

/**
 * The phone number a `messages` change is about, unknown fields included.
 *
 * @useDeclaredType
 */
export type WebhookMetadata = z.output<typeof WebhookMetadataSchema>;

/**
 * A WhatsApp user a change is about, from `value.contacts`: the sender of an
 * inbound message, the recipient of a `sent`, `delivered` or `read` status, or a
 * user whose marketing preference changed. A user who has adopted a username may
 * have no `wa_id`: Meta leaves the phone number out when it cannot share it, and
 * `user_id` identifies the user instead.
 */
export const InboundContactSchema = z.looseObject({
  /**
   * The user's WhatsApp id. It can differ from the phone number the user messages
   * from, and is absent when Meta does not share the user's phone number.
   */
  wa_id: z.string().optional(),
  /**
   * The user's business-scoped user id: a country code and a period, then up to
   * 128 letters and digits. The same user has a different one for each business
   * portfolio.
   */
  user_id: z.string().optional(),
  /**
   * The user's parent business-scoped user id (`ENT.` after the country code),
   * shared by every business portfolio enrolled in the same parent account. Sent
   * only when the business has parent business-scoped user ids enabled.
   */
  parent_user_id: z.string().optional(),
  /** The user's WhatsApp profile. */
  profile: z
    .looseObject({
      /** The name the user set in WhatsApp. */
      name: z.string().optional(),
      /**
       * The user's WhatsApp username, when they have adopted one. Absent on `sent`
       * statuses.
       */
      username: z.string().optional(),
    })
    .optional(),
  /** Present only when the identity change check is enabled for the number. */
  identity_key_hash: z.string().optional(),
});

/**
 * A sender's contact entry, unknown fields included.
 *
 * @useDeclaredType
 */
export type InboundContact = z.output<typeof InboundContactSchema>;

/**
 * The Click to WhatsApp ad a message came from. Meta can attach it to a message
 * of any type.
 */
export const ReferralSchema = z.looseObject({
  /** The ad's URL. */
  source_url: z.string().optional(),
  /** The ad's id. */
  source_id: z.string().optional(),
  /** `ad`. */
  source_type: z.string().optional(),
  /** The ad's primary text. */
  body: z.string().optional(),
  /** The ad's headline. */
  headline: z.string().optional(),
  /** `image` or `video`. */
  media_type: z.string().optional(),
  /** The ad's image, for an image ad. */
  image_url: z.string().optional(),
  /** The ad's video, for a video ad. */
  video_url: z.string().optional(),
  /** The video's thumbnail, for a video ad. */
  thumbnail_url: z.string().optional(),
  /** The ad click id. Absent for ads shown in WhatsApp Status. */
  ctwa_clid: z.string().optional(),
  /** The greeting the ad showed. */
  welcome_message: z
    .looseObject({
      /** The greeting text. */
      text: z.string().optional(),
    })
    .optional(),
});

/**
 * A Click to WhatsApp ad referral, unknown fields included.
 *
 * @useDeclaredType
 */
export type Referral = z.output<typeof ReferralSchema>;

/**
 * An error inside a webhook: in `value.errors` (system, app or account level), in
 * an `unsupported` message, or on a `failed` status. Classify it with
 * `classifyMetaError({ code })`.
 */
export const WebhookErrorSchema = z.looseObject({
  /** Meta's error code, e.g. `131047`. */
  code: z.number(),
  /** A short description of the error. */
  title: z.string().optional(),
  /** Meta's message for the error, usually the same as `title`. */
  message: z.string().optional(),
  /** More detail on the error. */
  error_data: z
    .looseObject({
      /** What went wrong, sometimes naming the field or the cause. */
      details: z.string().optional(),
    })
    .optional(),
  /** A link to Meta's error code documentation. */
  href: z.string().optional(),
});

/**
 * An error carried by a webhook, unknown fields included.
 *
 * @useDeclaredType
 */
export type WebhookError = z.output<typeof WebhookErrorSchema>;

// ---------------------------------------------------------------------------
// messages webhook reference: inbound messages, one section per type page
// ---------------------------------------------------------------------------

/** What the message refers to: a quoted or replied-to message, a forward, or a product. */
const InboundContextSchema = z.looseObject({
  /** The business number of the message being replied to. */
  from: z.string().optional(),
  /** Id of the message being replied to (`wamid.…`). */
  id: z.string().optional(),
  /** The message was forwarded up to five times. */
  forwarded: z.boolean().optional(),
  /** The message was forwarded more than five times. */
  frequently_forwarded: z.boolean().optional(),
  /** The product the user asked about with a "Message business" button. */
  referred_product: z
    .looseObject({
      /** The catalog's id. */
      catalog_id: z.string().optional(),
      /** The product's retailer id. */
      product_retailer_id: z.string().optional(),
    })
    .optional(),
});

/** Fields every inbound message has. */
const inbound = {
  /**
   * The sender's phone number, digits only. Absent when the sender has adopted a
   * username and Meta cannot share the number; `from_user_id` is there instead.
   */
  from: z.string().optional(),
  /** The sender's business-scoped user id. */
  from_user_id: z.string().optional(),
  /** The sender's parent business-scoped user id, when parent ids are enabled. */
  from_parent_user_id: z.string().optional(),
  /** The message id (`wamid.…`). */
  id: z.string().min(1),
  /** When the message was sent, in Unix seconds, as a string. */
  timestamp: z.string(),
  /** Present on replies, forwards and "Message business" taps. */
  context: InboundContextSchema.optional(),
  /** Present when the message came from a Click to WhatsApp ad. */
  referral: ReferralSchema.optional(),
};

/** A media object of an inbound message. Download it with `MediaApi.download(id)`. */
const inboundMedia = {
  /** The media id. */
  id: z.string().min(1),
  /** The file's MIME type. */
  mime_type: z.string().optional(),
  /** SHA-256 of the file. */
  sha256: z.string().optional(),
  /** A short-lived download URL. `MediaApi.get(id)` remains the documented way to fetch media. */
  url: z.string().optional(),
};

// Text messages
const InboundTextSchema = z.looseObject({
  ...inbound,
  /** `text`. */
  type: z.literal('text'),
  /** The text. */
  text: z.looseObject({
    /** The message text. */
    body: z.string(),
  }),
});

// Image messages
const InboundImageSchema = z.looseObject({
  ...inbound,
  /** `image`. */
  type: z.literal('image'),
  /** The image. */
  image: z.looseObject({
    ...inboundMedia,
    /** The caption, when the user wrote one. */
    caption: z.string().optional(),
  }),
});

// Video messages
const InboundVideoSchema = z.looseObject({
  ...inbound,
  /** `video`. */
  type: z.literal('video'),
  /** The video. */
  video: z.looseObject({
    ...inboundMedia,
    /** The caption, when the user wrote one. */
    caption: z.string().optional(),
  }),
});

// Audio messages
const InboundAudioSchema = z.looseObject({
  ...inbound,
  /** `audio`. */
  type: z.literal('audio'),
  /** The audio file or voice note. */
  audio: z.looseObject({
    ...inboundMedia,
    /** `true` for a voice note recorded in WhatsApp. */
    voice: z.boolean().optional(),
  }),
});

// Document messages
const InboundDocumentSchema = z.looseObject({
  ...inbound,
  /** `document`. */
  type: z.literal('document'),
  /** The document. */
  document: z.looseObject({
    ...inboundMedia,
    /** The caption, when the user wrote one. */
    caption: z.string().optional(),
    /** The file name. */
    filename: z.string().optional(),
  }),
});

// Sticker messages
const InboundStickerSchema = z.looseObject({
  ...inbound,
  /** `sticker`. */
  type: z.literal('sticker'),
  /** The sticker. */
  sticker: z.looseObject({
    ...inboundMedia,
    /** `true` for an animated sticker. */
    animated: z.boolean().optional(),
  }),
});

// Reaction messages
const InboundReactionSchema = z.looseObject({
  ...inbound,
  /** `reaction`. */
  type: z.literal('reaction'),
  /** The reaction. */
  reaction: z.looseObject({
    /** Id of the message reacted to. */
    message_id: z.string(),
    /** The emoji. Absent when the user removed a reaction. */
    emoji: z.string().optional(),
  }),
});

// Location messages
const InboundLocationSchema = z.looseObject({
  ...inbound,
  /** `location`. */
  type: z.literal('location'),
  /** The location. */
  location: z.looseObject({
    /** Latitude in degrees. */
    latitude: z.number(),
    /** Longitude in degrees. */
    longitude: z.number(),
    /** The place's name. */
    name: z.string().optional(),
    /** The place's address. */
    address: z.string().optional(),
    /** A URL for the place. */
    url: z.string().optional(),
  }),
});

/** A labelled value on a contact card: a phone, email, URL or address. */
const ContactCardEntrySchema = z.looseObject({
  /** A label such as `HOME` or `WORK`. */
  type: z.string().optional(),
});

// Contacts messages
const InboundContactsSchema = z.looseObject({
  ...inbound,
  /** `contacts`. */
  type: z.literal('contacts'),
  /** The shared contact cards. */
  contacts: z.array(
    z.looseObject({
      /** The contact's name parts. */
      name: z
        .looseObject({
          /** The full name as shown. */
          formatted_name: z.string().optional(),
          /** First name. */
          first_name: z.string().optional(),
          /** Last name. */
          last_name: z.string().optional(),
        })
        .optional(),
      /** Phone numbers. A `wa_id` is present when the number is on WhatsApp. */
      phones: z
        .array(
          ContactCardEntrySchema.extend({
            /** The number as written on the card. */
            phone: z.string().optional(),
            /** The number's WhatsApp id. */
            wa_id: z.string().optional(),
          }),
        )
        .optional(),
      /** Email addresses. */
      emails: z
        .array(
          ContactCardEntrySchema.extend({
            /** The address. */
            email: z.string().optional(),
          }),
        )
        .optional(),
      /** Postal addresses. */
      addresses: z.array(ContactCardEntrySchema).optional(),
      /** Web addresses. */
      urls: z.array(ContactCardEntrySchema).optional(),
      /** The organisation the contact works for. */
      org: z.looseObject({}).optional(),
      /** Birthday, `YYYY-MM-DD`. */
      birthday: z.string().optional(),
      /**
       * The contact in vCard form, base64-encoded. It repeats the name and numbers of the card
       * and is personal data like the rest of it.
       */
      vcard: z.string().optional(),
      /** Sent by Meta; the value is not documented. */
      origin: z.string().optional(),
    }),
  ),
});

// Button messages
const InboundButtonSchema = z.looseObject({
  ...inbound,
  /** `button`: a quick-reply button of a template message was tapped. */
  type: z.literal('button'),
  /** The tapped button. */
  button: z.looseObject({
    /** The button's label. */
    text: z.string(),
    /** The payload set for the button when the template was sent. */
    payload: z.string().optional(),
  }),
});

// Interactive messages; Flows Webhooks
const ButtonReplySchema = z.looseObject({
  /** `button_reply`: a reply button was tapped. */
  type: z.literal('button_reply'),
  /** The tapped button. */
  button_reply: z.looseObject({
    /** The button id set when the message was sent. */
    id: z.string(),
    /** The button's label. */
    title: z.string(),
  }),
});

const ListReplySchema = z.looseObject({
  /** `list_reply`: a list row was chosen. */
  type: z.literal('list_reply'),
  /** The chosen row. */
  list_reply: z.looseObject({
    /** The row id set when the message was sent. */
    id: z.string(),
    /** The row's title. */
    title: z.string(),
    /** The row's description, when it has one. */
    description: z.string().optional(),
  }),
});

const NfmReplySchema = z.looseObject({
  /** `nfm_reply`: a flow was completed, or another native form was submitted. */
  type: z.literal('nfm_reply'),
  /** The submission. */
  nfm_reply: z.looseObject({
    /** `flow` for a flow completion. Other forms (such as `address_message`) use their own name. */
    name: z.string().optional(),
    /** The text shown in the chat, e.g. `Sent`. */
    body: z.string().optional(),
    /** The answers as a JSON string. For a flow it includes `flow_token`. */
    response_json: z.string(),
  }),
});

/** An interactive reply type Myna does not model. */
const OtherInteractiveSchema = z.looseObject({
  /** Meta's name for the reply type. */
  type: z.string(),
});

const InteractiveReplySchema = taggedUnion(
  'type',
  { button_reply: ButtonReplySchema, list_reply: ListReplySchema, nfm_reply: NfmReplySchema },
  OtherInteractiveSchema,
);

const InboundInteractiveSchema = z.looseObject({
  ...inbound,
  /** `interactive`: a reply to an interactive message, or a completed flow. */
  type: z.literal('interactive'),
  /** The reply, discriminated on its own `type`. */
  interactive: InteractiveReplySchema,
});

// Order messages
const InboundOrderSchema = z.looseObject({
  ...inbound,
  /** `order`: the user sent a cart. */
  type: z.literal('order'),
  /** The cart. */
  order: z
    .looseObject({
      /** The catalog's id. */
      catalog_id: z.string().optional(),
      /** Text the user sent with the order. */
      text: z.string().optional(),
      /** The products and quantities ordered. */
      product_items: z
        .array(
          z.looseObject({
            /** The product's retailer id. */
            product_retailer_id: z.string().optional(),
            /** How many. */
            quantity: z.number().optional(),
            /** The unit price. */
            item_price: z.number().optional(),
            /** ISO 4217 currency code. */
            currency: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

// System messages
const InboundSystemSchema = z.looseObject({
  ...inbound,
  /**
   * `system`, e.g. the user changed their phone number. A number change gives the
   * user a new business-scoped user id too; the sender fields of the message may
   * still name the user as they were before the change.
   */
  type: z.literal('system'),
  /** What happened. */
  system: z
    .looseObject({
      /** A description of the change. */
      body: z.string().optional(),
      /**
       * The user's new phone number, for a number change. Absent when Meta cannot
       * share it, the usual case for `user_changed_user_id`.
       */
      wa_id: z.string().optional(),
      /** The user's new business-scoped user id, for a number change. */
      user_id: z.string().optional(),
      /** The user's new parent business-scoped user id, when parent ids are enabled. */
      parent_user_id: z.string().optional(),
      /** The user's business-scoped user id before the change. */
      previous_user_id: z.string().optional(),
      /** The user's parent business-scoped user id before the change, when enabled. */
      previous_parent_user_id: z.string().optional(),
      /**
       * The kind of change. For a phone number change: `user_changed_number` when
       * the new number can be shared, `user_changed_user_id` when only the new
       * business-scoped user id can be. Other values pass through as sent.
       */
      type: z.string().optional(),
    })
    .optional(),
});

// Unsupported messages
const InboundUnsupportedSchema = z.looseObject({
  ...inbound,
  /** `unsupported`: a message type the Cloud API cannot deliver. */
  type: z.literal('unsupported'),
  /** Why the message could not be delivered. */
  errors: z.array(WebhookErrorSchema).optional(),
  /** The type the user sent, when Meta names it. */
  unsupported: z
    .looseObject({
      /** Meta's name for the unsupported type. */
      type: z.string().optional(),
    })
    .optional(),
});

// Edit messages
const InboundEditSchema = z.looseObject({
  ...inbound,
  /** `edit`: the user edited an earlier message. */
  type: z.literal('edit'),
  /** The edit. */
  edit: z.looseObject({
    /** Id of the message that was edited. */
    original_message_id: z.string(),
    /** The edited message, in the shape of an inbound message without its envelope. */
    message: z.looseObject({}).optional(),
  }),
});

// Revoke messages
const InboundRevokeSchema = z.looseObject({
  ...inbound,
  /** `revoke`: the user deleted an earlier message. */
  type: z.literal('revoke'),
  /** The deletion. */
  revoke: z.looseObject({
    /** Id of the message that was deleted. */
    original_message_id: z.string(),
  }),
});

/** A message type Myna does not model. */
const OtherInboundSchema = z.looseObject({
  ...inbound,
  /** Meta's name for the message type. */
  type: z.string(),
});

/**
 * A message a WhatsApp user sent, one item of `value.messages`, discriminated on
 * `type`. A documented type must have the fields Myna relies on for it (the text
 * body, a media `id`, the reacted-to message, the coordinates, the contact
 * cards, the button text, the reply's `id` and `title` or a flow's
 * `response_json`, the edited or deleted message's id). Any other `type` parses
 * through a fallback branch with only the common fields.
 */
export const InboundMessageSchema = taggedUnion(
  'type',
  {
    text: InboundTextSchema,
    image: InboundImageSchema,
    video: InboundVideoSchema,
    audio: InboundAudioSchema,
    document: InboundDocumentSchema,
    sticker: InboundStickerSchema,
    reaction: InboundReactionSchema,
    location: InboundLocationSchema,
    contacts: InboundContactsSchema,
    button: InboundButtonSchema,
    interactive: InboundInteractiveSchema,
    order: InboundOrderSchema,
    system: InboundSystemSchema,
    unsupported: InboundUnsupportedSchema,
    edit: InboundEditSchema,
    revoke: InboundRevokeSchema,
  } satisfies Record<InboundMessageType, z.ZodType>,
  OtherInboundSchema,
);

/**
 * An inbound message, unknown fields included. Narrow a documented type with
 * `Extract<InboundMessage, { type: 'image' }>`; the fallback member has
 * `type: string`.
 *
 * @useDeclaredType
 */
export type InboundMessage = z.output<typeof InboundMessageSchema>;

// ---------------------------------------------------------------------------
// Status messages webhook reference
// ---------------------------------------------------------------------------

/**
 * How Meta priced a message. It arrives on `sent`, and on one of `delivered` or
 * `read`. Decide whether a message was charged from `type` (and `billable`
 * while Meta still sends it), not from `category` alone.
 */
export const PricingSchema = z.looseObject({
  /** Whether the message is charged. Meta plans to retire this field in favour of `type`. */
  billable: z.boolean().optional(),
  /** `PMP` (per-message pricing), or `CBP` on payloads from before July 2025. */
  pricing_model: z.string().optional(),
  /** `regular` (charged), `free_customer_service` or `free_entry_point`. */
  type: z.string().optional(),
  /** The rate applied: `marketing`, `utility`, `authentication`, `service`, … */
  category: z.string().optional(),
});

/**
 * Pricing of a message as a status reports it, unknown fields included.
 *
 * @useDeclaredType
 */
export type Pricing = z.output<typeof PricingSchema>;

/**
 * The conversation a message belongs to. From Graph API v24.0, Meta sends it
 * only for messages inside a free entry point window.
 */
export const ConversationSchema = z.looseObject({
  /** The conversation id. */
  id: z.string().optional(),
  /** When the conversation expires, in Unix seconds, as a string. On `sent` only. */
  expiration_timestamp: z.string().optional(),
  /** Where the conversation came from. */
  origin: z
    .looseObject({
      /** The conversation category, e.g. `service` or `referral_conversion`. */
      type: z.string().optional(),
    })
    .optional(),
});

/**
 * A conversation as a status reports it, unknown fields included.
 *
 * @useDeclaredType
 */
export type Conversation = z.output<typeof ConversationSchema>;

/** Fields every status has. */
const statusFields = {
  /** Id of the outbound message (`wamid.…`), as the send returned it. */
  id: z.string().min(1),
  /** When the status changed, in Unix seconds, as a string. */
  timestamp: z.string(),
  /**
   * The recipient's phone number, or a group id for a group message. Absent when
   * the message was sent to a business-scoped user id and Meta cannot share the
   * number; `recipient_user_id` is there instead.
   */
  recipient_id: z.string().optional(),
  /**
   * The recipient's business-scoped user id. Absent on a `failed` status of a
   * message sent to a phone number.
   */
  recipient_user_id: z.string().optional(),
  /** The recipient's parent business-scoped user id, when parent ids are enabled. */
  recipient_parent_user_id: z.string().optional(),
  /**
   * `individual`, or `group` for a message sent to a group, whose `recipient_id`
   * is then the group's id rather than a user's.
   */
  recipient_type: z.string().optional(),
  /** The `biz_opaque_callback_data` the message was sent with. */
  biz_opaque_callback_data: z.string().optional(),
  /** The conversation, when Meta sends one. */
  conversation: ConversationSchema.optional(),
  /** How the message was priced, on the statuses that carry pricing. */
  pricing: PricingSchema.optional(),
  /** Why the message failed. */
  errors: z.array(WebhookErrorSchema).optional(),
};

/** The schema of one documented status. */
function statusSchema<S extends DeliveryStatus>(status: S) {
  return z.looseObject({
    ...statusFields,
    /** The new status. */
    status: z.literal(status),
  });
}

/** A status Myna does not model. */
const OtherStatusSchema = z.looseObject({
  ...statusFields,
  /** Meta's name for the status. */
  status: z.string(),
});

/**
 * A status update for a message the business sent, one item of
 * `value.statuses`, discriminated on `status`. Statuses arrive out of order and
 * more than once; fold them with {@link nextStatus}. A status outside
 * {@link DELIVERY_STATUSES} parses through a fallback branch.
 */
export const MessageStatusSchema = taggedUnion(
  'status',
  {
    sent: statusSchema('sent'),
    delivered: statusSchema('delivered'),
    read: statusSchema('read'),
    played: statusSchema('played'),
    failed: statusSchema('failed'),
    deleted: statusSchema('deleted'),
  } satisfies Record<DeliveryStatus, z.ZodType>,
  OtherStatusSchema,
);

/**
 * A status update, unknown fields included.
 *
 * @useDeclaredType
 */
export type MessageStatus = z.output<typeof MessageStatusSchema>;

// ---------------------------------------------------------------------------
// messages webhook reference: the change value
// ---------------------------------------------------------------------------

/**
 * The `value` of a `messages` change: inbound messages (with their senders in
 * `contacts`), statuses of outbound messages, or system, app and account
 * errors. A change usually carries one of the three arrays.
 */
export const MessagesChangeValueSchema = z.looseObject({
  /** `whatsapp`. */
  messaging_product: z.string().optional(),
  /** The business phone number the change is about. */
  metadata: WebhookMetadataSchema,
  /**
   * The users the change is about: the senders of `messages`, and the recipients
   * of `sent`, `delivered` and `read` statuses. Absent for system messages,
   * `failed` statuses and errors.
   */
  contacts: z.array(InboundContactSchema).optional(),
  /** Messages users sent. */
  messages: z.array(InboundMessageSchema).optional(),
  /** Statuses of messages the business sent. */
  statuses: z.array(MessageStatusSchema).optional(),
  /** System, app or account errors. */
  errors: z.array(WebhookErrorSchema).optional(),
});

/**
 * The value of a `messages` change, unknown fields included.
 *
 * @useDeclaredType
 */
export type MessagesChangeValue = z.output<typeof MessagesChangeValueSchema>;

// ---------------------------------------------------------------------------
// Other webhook fields, one reference page each
// ---------------------------------------------------------------------------

/** Meta sends template ids as numbers in these webhooks; a string is accepted too. */
const TemplateIdSchema = z.union([z.number(), z.string()]);

/** The `value` of a `message_template_status_update` change: a template's review or quality status changed. */
export const TemplateStatusUpdateSchema = z.looseObject({
  /** The new status, e.g. `APPROVED`, `REJECTED`, `PAUSED`, `DISABLED` or `REINSTATED`. */
  event: z.string(),
  /** The template's id. */
  message_template_id: TemplateIdSchema,
  /** The template's name. */
  message_template_name: z.string().optional(),
  /** The template's language and locale code. */
  message_template_language: z.string().optional(),
  /** Why, e.g. `NONE`, `INVALID_FORMAT` or `PROMOTIONAL`. */
  reason: z.string().nullable().optional(),
  /** The template's category. */
  message_template_category: z.string().optional(),
  /** When a disabled template was disabled. */
  disable_info: z.looseObject({}).optional(),
  /** Title and description of a lock or unlock. */
  other_info: z.looseObject({}).optional(),
  /** Reason and recommendation for a rejection with `INVALID_FORMAT`. */
  rejection_info: z.looseObject({}).optional(),
});

/**
 * A template status change, unknown fields included.
 *
 * @useDeclaredType
 */
export type TemplateStatusUpdate = z.output<typeof TemplateStatusUpdateSchema>;

/** The `value` of a `message_template_quality_update` change: a template's quality score changed. */
export const TemplateQualityUpdateSchema = z.looseObject({
  /** The template's id. */
  message_template_id: TemplateIdSchema,
  /** The new score: `GREEN`, `YELLOW`, `RED` or `UNKNOWN`. */
  new_quality_score: z.string(),
  /** The score before the change. */
  previous_quality_score: z.string().optional(),
  /** The template's name. */
  message_template_name: z.string().optional(),
  /** The template's language and locale code. */
  message_template_language: z.string().optional(),
});

/**
 * A template quality change, unknown fields included.
 *
 * @useDeclaredType
 */
export type TemplateQualityUpdate = z.output<typeof TemplateQualityUpdateSchema>;

/**
 * The `value` of a `template_category_update` change. Meta sends one a day ahead
 * of recategorising a template (with `correct_category` and
 * `category_update_timestamp`), and one when the change is made (with
 * `previous_category`).
 */
export const TemplateCategoryUpdateSchema = z.looseObject({
  /** The template's id. */
  message_template_id: TemplateIdSchema,
  /** The template's category now, or after the change. */
  new_category: z.string(),
  /** The category before a completed change. */
  previous_category: z.string().optional(),
  /** The category Meta will move the template to. */
  correct_category: z.string().optional(),
  /** When Meta will make the change, in Unix seconds. */
  category_update_timestamp: z.number().optional(),
  /** The template's name. */
  message_template_name: z.string().optional(),
  /** The template's language and locale code. */
  message_template_language: z.string().optional(),
});

/**
 * A template category change or notice, unknown fields included.
 *
 * @useDeclaredType
 */
export type TemplateCategoryUpdate = z.output<typeof TemplateCategoryUpdateSchema>;

/**
 * The `value` of an `account_update` change: something happened to the
 * WhatsApp Business Account, such as a policy violation, a restriction, a ban,
 * or a partner being added or removed. The objects that describe each event are
 * kept as sent.
 */
export const AccountUpdateSchema = z.looseObject({
  /** What happened, e.g. `ACCOUNT_VIOLATION`, `ACCOUNT_RESTRICTION` or `DISABLED_UPDATE`. */
  event: z.string(),
  /** The business account and its owner, for partner and ad account events. */
  waba_info: z.looseObject({}).optional(),
  /** The violation, for `ACCOUNT_VIOLATION`. */
  violation_info: z.looseObject({}).optional(),
  /** The ban, for `DISABLED_UPDATE`. */
  ban_info: z.looseObject({}).optional(),
  /** The restrictions, for `ACCOUNT_RESTRICTION`. */
  restriction_info: z.array(z.looseObject({})).optional(),
});

/**
 * An account update, unknown fields included.
 *
 * @useDeclaredType
 */
export type AccountUpdate = z.output<typeof AccountUpdateSchema>;

/**
 * The `value` of a `phone_number_quality_update` change: a phone number's
 * messaging limit or throughput changed. It names the number only by its display
 * form; there is no phone-number id.
 */
export const PhoneNumberQualityUpdateSchema = z.looseObject({
  /** What happened, e.g. `ONBOARDING` or `THROUGHPUT_UPGRADE`. */
  event: z.string(),
  /** The number's display form. */
  display_phone_number: z.string().optional(),
  /**
   * The messaging limit tier, e.g. `TIER_2K`, on payloads from before February
   * 2026, when Meta replaced it with `max_daily_conversations_per_business`.
   */
  current_limit: z.string().optional(),
  /** The tier before a messaging limit change. */
  old_limit: z.string().optional(),
  /** The daily messaging limit, e.g. `TIER_2K`. */
  max_daily_conversations_per_business: z.string().optional(),
});

/**
 * A phone number quality or limit change, unknown fields included.
 *
 * @useDeclaredType
 */
export type PhoneNumberQualityUpdate = z.output<typeof PhoneNumberQualityUpdateSchema>;

/**
 * The `value` of a `phone_number_name_update` change: Meta decided on a display
 * name request. Like quality updates, it carries no phone-number id.
 */
export const PhoneNumberNameUpdateSchema = z.looseObject({
  /** `APPROVED`, `REJECTED`, `PENDING` or `DEFERRED`. */
  decision: z.string(),
  /** The number's display form. */
  display_phone_number: z.string().optional(),
  /** The display name that was requested. */
  requested_verified_name: z.string().optional(),
  /** Why a name was rejected; `null` or absent otherwise. */
  rejection_reason: z.string().nullable().optional(),
});

/**
 * A display name decision, unknown fields included.
 *
 * @useDeclaredType
 */
export type PhoneNumberNameUpdate = z.output<typeof PhoneNumberNameUpdateSchema>;

/**
 * The `value` of a `business_username_updates` change: the username of a
 * business phone number changed status. Like the other phone number fields, it
 * names the number only by its display form.
 */
export const BusinessUsernameUpdateSchema = z.looseObject({
  /** The business number's display form. */
  display_phone_number: z.string(),
  /** The username whose status changed. Absent when `status` is `deleted`. */
  username: z.string().optional(),
  /**
   * `approved`: visible to WhatsApp users, after a reservation, a change in the
   * WhatsApp Business app, or a Meta revocation that replaced the username with
   * a generated one. `reserved`: held for the number, not yet visible.
   * `deleted`: deleted in the WhatsApp Business app, or revoked by Meta (see
   * `context`).
   */
  status: z.string(),
  /** Why, when Meta says: `revoked` when Meta revoked the username. */
  context: z.string().optional(),
});

/**
 * A business username status change, unknown fields included.
 *
 * @useDeclaredType
 */
export type BusinessUsernameUpdate = z.output<typeof BusinessUsernameUpdateSchema>;

/**
 * The `value` of a `user_preferences` change: users stopped or resumed
 * marketing messages from the business. Honour a `stop` before sending the next
 * marketing template; Meta otherwise rejects it with error 131050.
 */
export const UserPreferencesUpdateSchema = z.looseObject({
  /** `whatsapp`. */
  messaging_product: z.string().optional(),
  /** The business phone number the users wrote to. */
  metadata: WebhookMetadataSchema.optional(),
  /** The users, with their profile names. */
  contacts: z.array(InboundContactSchema).optional(),
  /** One entry per preference change. */
  user_preferences: z.array(
    z.looseObject({
      /** The user's WhatsApp id; absent when Meta does not share the user's phone number. */
      wa_id: z.string().optional(),
      /** The user's business-scoped user id. */
      user_id: z.string().optional(),
      /** The user's parent business-scoped user id, when parent ids are enabled. */
      parent_user_id: z.string().optional(),
      /** What the preference is about: `marketing_messages`. */
      category: z.string(),
      /** `stop` or `resume`. */
      value: z.string(),
      /** A description of the change. */
      detail: z.string().optional(),
      /** When the user changed the preference, in Unix seconds. */
      timestamp: z.union([z.number(), z.string()]).optional(),
    }),
  ),
});

/**
 * Marketing preference changes, unknown fields included.
 *
 * @useDeclaredType
 */
export type UserPreferencesUpdate = z.output<typeof UserPreferencesUpdateSchema>;

// ---------------------------------------------------------------------------
// Graph API "Webhooks: Getting Started": the envelope
// ---------------------------------------------------------------------------

/** A change of a field Myna does not type. Its `value` is kept as sent. */
const OtherChangeSchema = z.looseObject({
  /** Meta's name for the field. */
  field: z.string(),
  /** The change, in that field's own shape. */
  value: z.unknown(),
});

/** A change of one of {@link WEBHOOK_FIELDS}, with the value schema for that field. */
function fieldChange<F extends WebhookField, V extends z.ZodType>(field: F, value: V) {
  return z.looseObject({
    /** The webhook field. */
    field: z.literal(field),
    /** The change. */
    value,
  });
}

/**
 * One change of an entry, discriminated on `field`. A field outside
 * {@link WEBHOOK_FIELDS} parses through a fallback branch that keeps `value` as
 * sent.
 */
export const WebhookChangeSchema = taggedUnion(
  'field',
  {
    messages: fieldChange('messages', MessagesChangeValueSchema),
    message_template_status_update: fieldChange(
      'message_template_status_update',
      TemplateStatusUpdateSchema,
    ),
    message_template_quality_update: fieldChange(
      'message_template_quality_update',
      TemplateQualityUpdateSchema,
    ),
    template_category_update: fieldChange('template_category_update', TemplateCategoryUpdateSchema),
    account_update: fieldChange('account_update', AccountUpdateSchema),
    phone_number_quality_update: fieldChange(
      'phone_number_quality_update',
      PhoneNumberQualityUpdateSchema,
    ),
    phone_number_name_update: fieldChange('phone_number_name_update', PhoneNumberNameUpdateSchema),
    business_username_updates: fieldChange(
      'business_username_updates',
      BusinessUsernameUpdateSchema,
    ),
    user_preferences: fieldChange('user_preferences', UserPreferencesUpdateSchema),
  } satisfies Record<WebhookField, z.ZodType>,
  OtherChangeSchema,
);

/**
 * One change of a webhook entry, unknown fields included.
 *
 * @useDeclaredType
 */
export type WebhookChange = z.output<typeof WebhookChangeSchema>;

/**
 * A webhook POST body: entries for business accounts, each with its changes.
 * One body can batch many changes (up to 1 000 updates), and Meta sends bodies
 * of up to 3 MB.
 */
export const WebhookPayloadSchema = z.looseObject({
  /** `whatsapp_business_account`. */
  object: z.string(),
  /** One entry per business account. */
  entry: z.array(
    z.looseObject({
      /** The WhatsApp Business Account id. */
      id: z.string(),
      /** When Meta sent the entry, in Unix seconds. Absent on `messages` changes. */
      time: z.number().optional(),
      /** The changes, in order. */
      changes: z.array(WebhookChangeSchema),
    }),
  ),
});

/**
 * A webhook body as Meta sent it, unknown fields included.
 *
 * @useDeclaredType
 */
export type WebhookPayload = z.output<typeof WebhookPayloadSchema>;
