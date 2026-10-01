import { z } from 'zod';
import { LIMITS } from './limits.js';

// ---------------------------------------------------------------------------
// Messages reference: the envelope every send shares
// ---------------------------------------------------------------------------

/**
 * A recipient as Meta accepts it: a phone number in international format (with
 * or without the leading `+`) or a WhatsApp id. Meta is the authority on
 * whether the number is reachable, so this checks shape only.
 */
export const RecipientSchema = z
  .string()
  .trim()
  .regex(/^\+?\d{6,20}$/, 'expected a phone number in international format, digits only');

/** Quote an earlier message, shown as a reply bubble. */
export const ReplyContextSchema = z.looseObject({
  message_id: z.string().min(1),
});

const envelope = {
  messaging_product: z.literal('whatsapp'),
  recipient_type: z.literal('individual').optional(),
  to: RecipientSchema,
  context: ReplyContextSchema.optional(),
  /** Free-form tag echoed back in status webhooks for this message. */
  biz_opaque_callback_data: z.string().max(LIMITS.callbackData).optional(),
};

/** An absolute `https:` URL. Meta fetches it itself; plain `http:` and `data:` links fail. */
const HttpsUrlSchema = z.string().refine(isHttpsUrl, 'expected an absolute https: URL');

function isHttpsUrl(value: string): boolean {
  return URL.canParse(value) && new URL(value).protocol === 'https:';
}

/**
 * An object that can carry fields beyond the known ones, tagged by `Key`. Values
 * whose tag is in `known` must satisfy that schema, with issue paths pointing
 * into the value; any other tag passes through untouched, so a component or
 * parameter type Meta adds later can still be sent.
 */
function openUnion<Key extends string, Known extends Record<string, z.ZodType>>(
  key: Key,
  known: Known,
): z.ZodType<
  z.output<Known[keyof Known]> | ({ [K in Key]: string } & { [field: string]: unknown }),
  z.input<Known[keyof Known]> | ({ [K in Key]: string } & { [field: string]: unknown })
> {
  const tagged = z.looseObject({ [key]: z.string() } as Record<Key, z.ZodString>);
  return tagged.superRefine((value, ctx) => {
    const tag = (value as Record<string, unknown>)[key] as string;
    const schema = Object.hasOwn(known, tag) ? known[tag] : undefined;
    const result = schema?.safeParse(value);
    if (result === undefined || result.success) return;
    for (const issue of result.error.issues) {
      ctx.addIssue({ code: 'custom', message: issue.message, path: [...issue.path] });
    }
    // The value is returned as received, so the declared union type is exact.
  }) as never;
}

// ---------------------------------------------------------------------------
// Text messages
// ---------------------------------------------------------------------------

/** A plain text message. */
export const TextMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('text'),
  text: z.looseObject({
    body: z.string().min(1).max(LIMITS.textBody),
    preview_url: z.boolean().optional(),
  }),
});

// ---------------------------------------------------------------------------
// Image messages; Video messages; Document messages; Audio messages; Sticker messages
// ---------------------------------------------------------------------------

/** Media is named by an uploaded media `id` or a public `link`, never both. */
const mediaSource = {
  /** Id of media uploaded to this phone number. Preferred over `link`. */
  id: z.string().min(1).optional(),
  /** Public `https:` URL Meta downloads the media from. */
  link: HttpsUrlSchema.optional(),
};

function hasOneSource(media: { id?: string | undefined; link?: string | undefined }): boolean {
  return (media.id === undefined) !== (media.link === undefined);
}

const ONE_SOURCE = 'expected exactly one of id or link';

const MediaObjectSchema = z.looseObject(mediaSource).refine(hasOneSource, ONE_SOURCE);

const CaptionedMediaSchema = z
  .looseObject({ ...mediaSource, caption: z.string().max(LIMITS.caption).optional() })
  .refine(hasOneSource, ONE_SOURCE);

/** An image message: JPEG or PNG, with an optional caption. */
export const ImageMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('image'),
  image: CaptionedMediaSchema,
});

/** A video message, with an optional caption. */
export const VideoMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('video'),
  video: CaptionedMediaSchema,
});

/** A document message. `filename` sets the name and icon the recipient sees. */
export const DocumentMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('document'),
  document: z
    .looseObject({
      ...mediaSource,
      caption: z.string().max(LIMITS.caption).optional(),
      filename: z.string().min(1).optional(),
    })
    .refine(hasOneSource, ONE_SOURCE),
});

/** An audio message. `voice: true` sends an Ogg/Opus file as a voice message. No caption. */
export const AudioMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('audio'),
  audio: z
    .looseObject({ ...mediaSource, voice: z.boolean().optional() })
    .refine(hasOneSource, ONE_SOURCE),
});

/** A sticker message: a WebP image. No caption. */
export const StickerMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('sticker'),
  sticker: MediaObjectSchema,
});

// ---------------------------------------------------------------------------
// Location messages
// ---------------------------------------------------------------------------

/** Decimal degrees, as a number or as Meta's documented numeric string. */
function coordinate(limit: number, label: string) {
  return z
    .union([
      z.number(),
      z.string().regex(/^[+-]?\d+(\.\d+)?$/, `expected ${label} in decimal degrees`),
    ])
    .refine(
      (value) => Math.abs(Number(value)) <= limit,
      `expected ${label} between -${limit} and ${limit}`,
    );
}

const LocationObjectSchema = z.looseObject({
  latitude: coordinate(90, 'a latitude'),
  longitude: coordinate(180, 'a longitude'),
  name: z.string().optional(),
  address: z.string().optional(),
});

/** A location pin. */
export const LocationMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('location'),
  location: LocationObjectSchema,
});

// ---------------------------------------------------------------------------
// Template fundamentals; Template components (sending)
// ---------------------------------------------------------------------------

const TemplateTextParameterSchema = z.looseObject({
  type: z.literal('text'),
  text: z.string().min(1),
  /** Set for a template with named parameters; left out for positional ones. */
  parameter_name: z.string().min(1).optional(),
});

const templateHeaderParameters = {
  text: TemplateTextParameterSchema,
  image: z.looseObject({ type: z.literal('image'), image: MediaObjectSchema }),
  video: z.looseObject({ type: z.literal('video'), video: MediaObjectSchema }),
  document: z.looseObject({
    type: z.literal('document'),
    document: z
      .looseObject({ ...mediaSource, filename: z.string().min(1).optional() })
      .refine(hasOneSource, ONE_SOURCE),
  }),
  location: z.looseObject({ type: z.literal('location'), location: LocationObjectSchema }),
};

const TemplateHeaderComponentSchema = z.looseObject({
  type: z.literal('header'),
  parameters: z.array(openUnion('type', templateHeaderParameters)).min(1),
});

const TemplateBodyComponentSchema = z.looseObject({
  type: z.literal('body'),
  parameters: z
    .array(openUnion('type', { text: TemplateTextParameterSchema }))
    .min(1)
    .refine((parameters) => {
      const named = parameters.filter((p) => 'parameter_name' in p).length;
      return named === 0 || named === parameters.length;
    }, 'expected all parameters named or all positional, not a mix'),
});

/** Position of the button among all of the template's buttons, from 0. */
const ButtonIndexSchema = z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]);

const templateButtons = {
  quick_reply: z.looseObject({
    type: z.literal('button'),
    sub_type: z.literal('quick_reply'),
    index: ButtonIndexSchema,
    parameters: z
      .array(z.looseObject({ type: z.literal('payload'), payload: z.string().min(1) }))
      .min(1),
  }),
  url: z.looseObject({
    type: z.literal('button'),
    sub_type: z.literal('url'),
    index: ButtonIndexSchema,
    parameters: z.array(TemplateTextParameterSchema).min(1),
  }),
  copy_code: z.looseObject({
    type: z.literal('button'),
    sub_type: z.literal('copy_code'),
    index: ButtonIndexSchema,
    parameters: z
      .array(z.looseObject({ type: z.literal('coupon_code'), coupon_code: z.string().min(1) }))
      .min(1),
  }),
  flow: z.looseObject({
    type: z.literal('button'),
    sub_type: z.literal('flow'),
    index: ButtonIndexSchema,
    parameters: z
      .array(
        z.looseObject({
          type: z.literal('action'),
          action: z.looseObject({
            /** Identifies this flow session in the completion webhook. Meta uses `"unused"` when absent. */
            flow_token: z.string().min(1).optional(),
            /** Input data for the flow's first screen. */
            flow_action_data: z.record(z.string(), z.unknown()).optional(),
          }),
        }),
      )
      .min(1),
  }),
};

const TemplateComponentSchema = openUnion('type', {
  header: TemplateHeaderComponentSchema,
  body: TemplateBodyComponentSchema,
  button: openUnion('sub_type', templateButtons),
});

/**
 * A template message. `components` fills the template's variables: one header,
 * one body and one entry per button that takes a value, each button with its
 * `index`. Component and parameter types not listed here pass through as given.
 */
export const TemplateMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('template'),
  template: z.looseObject({
    name: z.string().min(1).max(LIMITS.templateName),
    language: z.looseObject({
      /** Language and locale code of an approved translation, e.g. `en_US`. */
      code: z.string().min(1),
    }),
    components: z
      .array(TemplateComponentSchema)
      .superRefine((components, ctx) => {
        const seen = new Map<string, number>();
        for (const [i, component] of components.entries()) {
          const c = component as Record<string, unknown>;
          if (c.type === 'header' || c.type === 'body') {
            const first = seen.get(c.type);
            if (first !== undefined) {
              ctx.addIssue({ code: 'custom', message: `expected one ${c.type}`, path: [i] });
            }
            seen.set(c.type, i);
          }
          if (c.type === 'button' && c.index !== undefined) {
            const key = `button ${String(c.index)}`;
            if (seen.has(key)) {
              ctx.addIssue({
                code: 'custom',
                message: 'duplicate button index',
                path: [i, 'index'],
              });
            }
            seen.set(key, i);
          }
        }
      })
      .optional(),
  }),
});

// ---------------------------------------------------------------------------
// Interactive reply buttons messages; Interactive list messages;
// Interactive Call-to-Action URL Button Messages; Sending a Flow
// ---------------------------------------------------------------------------

const InteractiveTextHeaderSchema = z.looseObject({
  type: z.literal('text'),
  text: z.string().min(1).max(LIMITS.interactiveHeaderText),
});

/** Header of a reply-buttons, CTA URL or flow message: text, or media by id or link. */
const InteractiveHeaderSchema = z.discriminatedUnion('type', [
  InteractiveTextHeaderSchema,
  z.looseObject({ type: z.literal('image'), image: MediaObjectSchema }),
  z.looseObject({ type: z.literal('video'), video: MediaObjectSchema }),
  z.looseObject({ type: z.literal('document'), document: MediaObjectSchema }),
]);

function interactiveBody(max: number) {
  return z.looseObject({ text: z.string().min(1).max(max) });
}

const InteractiveFooterSchema = z.looseObject({
  text: z.string().min(1).max(LIMITS.interactiveFooter),
});

const ReplyButtonsSchema = z.looseObject({
  type: z.literal('button'),
  header: InteractiveHeaderSchema.optional(),
  body: interactiveBody(LIMITS.interactiveBody),
  footer: InteractiveFooterSchema.optional(),
  action: z.looseObject({
    buttons: z
      .array(
        z.looseObject({
          type: z.literal('reply'),
          reply: z.looseObject({
            /** Comes back in the reply webhook when the button is tapped. */
            id: z.string().min(1).max(LIMITS.replyButtonId),
            title: z.string().min(1).max(LIMITS.replyButtonTitle),
          }),
        }),
      )
      .min(1)
      .max(LIMITS.replyButtons)
      .superRefine((buttons, ctx) => {
        const ids = new Set<string>();
        const titles = new Set<string>();
        for (const [i, { reply }] of buttons.entries()) {
          if (ids.has(reply.id)) {
            ctx.addIssue({
              code: 'custom',
              message: 'duplicate button id',
              path: [i, 'reply', 'id'],
            });
          }
          if (titles.has(reply.title)) {
            ctx.addIssue({
              code: 'custom',
              message: 'duplicate button title',
              path: [i, 'reply', 'title'],
            });
          }
          ids.add(reply.id);
          titles.add(reply.title);
        }
      }),
  }),
});

const ListSchema = z.looseObject({
  type: z.literal('list'),
  /** A list takes a text header only. */
  header: InteractiveTextHeaderSchema.optional(),
  body: interactiveBody(LIMITS.listBody),
  footer: InteractiveFooterSchema.optional(),
  action: z.looseObject({
    /** Label of the button that opens the list. */
    button: z.string().min(1).max(LIMITS.listButtonText),
    sections: z
      .array(
        z.looseObject({
          /** Required when the list has more than one section. */
          title: z.string().min(1).max(LIMITS.listSectionTitle).optional(),
          rows: z
            .array(
              z.looseObject({
                /** Comes back in the reply webhook when the row is chosen. */
                id: z.string().min(1).max(LIMITS.listRowId),
                title: z.string().min(1).max(LIMITS.listRowTitle),
                description: z.string().max(LIMITS.listRowDescription).optional(),
              }),
            )
            .min(1),
        }),
      )
      .min(1)
      .max(LIMITS.listSections)
      .superRefine((sections, ctx) => {
        const total = sections.reduce((sum, section) => sum + section.rows.length, 0);
        if (total > LIMITS.listRows) {
          ctx.addIssue({
            code: 'custom',
            message: `expected at most ${LIMITS.listRows} rows across all sections, got ${total}`,
            path: [],
          });
        }
        const ids = new Set<string>();
        for (const [s, section] of sections.entries()) {
          if (sections.length > 1 && section.title === undefined) {
            ctx.addIssue({
              code: 'custom',
              message: 'expected a title on every section of a list with several sections',
              path: [s, 'title'],
            });
          }
          for (const [r, row] of section.rows.entries()) {
            if (ids.has(row.id)) {
              ctx.addIssue({
                code: 'custom',
                message: 'duplicate row id',
                path: [s, 'rows', r, 'id'],
              });
            }
            ids.add(row.id);
          }
        }
      }),
  }),
});

const CtaUrlSchema = z.looseObject({
  type: z.literal('cta_url'),
  header: InteractiveHeaderSchema.optional(),
  body: interactiveBody(LIMITS.interactiveBody),
  footer: InteractiveFooterSchema.optional(),
  action: z.looseObject({
    name: z.literal('cta_url'),
    parameters: z.looseObject({
      display_text: z.string().min(1).max(LIMITS.ctaUrlDisplayText),
      url: HttpsUrlSchema,
    }),
  }),
});

const FlowSchema = z.looseObject({
  type: z.literal('flow'),
  header: InteractiveHeaderSchema.optional(),
  // Meta documents no cap for a flow message body.
  body: z.looseObject({ text: z.string().min(1) }),
  footer: InteractiveFooterSchema.optional(),
  action: z.looseObject({
    name: z.literal('flow'),
    parameters: z
      .looseObject({
        /** Meta documents `"3"`. */
        flow_message_version: z.string().min(1),
        /** Name the flow by `flow_id` or by `flow_name`, not both. */
        flow_id: z.string().min(1).optional(),
        flow_name: z.string().min(1).optional(),
        /** Label of the button that opens the flow. */
        flow_cta: z.string().min(1),
        flow_token: z.string().min(1).optional(),
        mode: z.enum(['draft', 'published']).optional(),
        flow_action: z.enum(['navigate', 'data_exchange']).optional(),
        flow_action_payload: z
          .looseObject({
            /** Id of the first screen. */
            screen: z.string().min(1),
            /** Input for the first screen: an object, or the same as a JSON string. */
            data: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(),
          })
          .optional(),
      })
      .refine(
        (p) => (p.flow_id === undefined) !== (p.flow_name === undefined),
        'expected exactly one of flow_id or flow_name',
      ),
  }),
});

/** An interactive message: reply buttons, a list, a CTA URL button or a flow. */
export const InteractiveMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('interactive'),
  interactive: z.discriminatedUnion('type', [
    ReplyButtonsSchema,
    ListSchema,
    CtaUrlSchema,
    FlowSchema,
  ]),
});

// ---------------------------------------------------------------------------
// Reaction messages
// ---------------------------------------------------------------------------

/** An emoji reaction to a message the user sent. An empty `emoji` removes the reaction. */
export const ReactionMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('reaction'),
  reaction: z.looseObject({
    message_id: z.string().min(1),
    emoji: z.string(),
  }),
});

// ---------------------------------------------------------------------------
// Contacts messages
// ---------------------------------------------------------------------------

// Contacts messages: at most 257 contacts per message. Kept here until LIMITS carries it.
const MAX_CONTACTS = 257;

const ContactSchema = z.looseObject({
  name: z.looseObject({
    /** The name the card shows. Required. */
    formatted_name: z.string().min(1),
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    middle_name: z.string().optional(),
    prefix: z.string().optional(),
    suffix: z.string().optional(),
  }),
  addresses: z.array(z.looseObject({})).optional(),
  /** `YYYY-MM-DD`. */
  birthday: z.string().optional(),
  emails: z.array(z.looseObject({ email: z.string().optional() })).optional(),
  org: z.looseObject({}).optional(),
  phones: z.array(z.looseObject({ phone: z.string().optional() })).optional(),
  urls: z.array(z.looseObject({ url: z.string().optional() })).optional(),
});

/** One or more contact cards. Every field besides `name.formatted_name` passes through as given. */
export const ContactsMessageSchema = z.looseObject({
  ...envelope,
  type: z.literal('contacts'),
  contacts: z.array(ContactSchema).min(1).max(MAX_CONTACTS),
});

// ---------------------------------------------------------------------------
// Every message type
// ---------------------------------------------------------------------------

/** Every outbound message type Myna can send, as Meta's wire format, discriminated on `type`. */
export const OutboundMessageSchema = z.discriminatedUnion('type', [
  TextMessageSchema,
  TemplateMessageSchema,
  ImageMessageSchema,
  VideoMessageSchema,
  DocumentMessageSchema,
  AudioMessageSchema,
  StickerMessageSchema,
  InteractiveMessageSchema,
  ReactionMessageSchema,
  LocationMessageSchema,
  ContactsMessageSchema,
]);

/** A text message in Meta's wire format. */
export type TextMessage = z.input<typeof TextMessageSchema>;
/** A template message in Meta's wire format. */
export type TemplateMessage = z.input<typeof TemplateMessageSchema>;
/** An image message in Meta's wire format. */
export type ImageMessage = z.input<typeof ImageMessageSchema>;
/** A video message in Meta's wire format. */
export type VideoMessage = z.input<typeof VideoMessageSchema>;
/** A document message in Meta's wire format. */
export type DocumentMessage = z.input<typeof DocumentMessageSchema>;
/** An audio message in Meta's wire format. */
export type AudioMessage = z.input<typeof AudioMessageSchema>;
/** A sticker message in Meta's wire format. */
export type StickerMessage = z.input<typeof StickerMessageSchema>;
/** An interactive message (reply buttons, list, CTA URL or flow) in Meta's wire format. */
export type InteractiveMessage = z.input<typeof InteractiveMessageSchema>;
/** A reaction message in Meta's wire format. */
export type ReactionMessage = z.input<typeof ReactionMessageSchema>;
/** A location message in Meta's wire format. */
export type LocationMessage = z.input<typeof LocationMessageSchema>;
/** A contacts message in Meta's wire format. */
export type ContactsMessage = z.input<typeof ContactsMessageSchema>;
/** Any message `MessagesApi.send` accepts, in Meta's wire format. */
export type OutboundMessage = z.input<typeof OutboundMessageSchema>;

// ---------------------------------------------------------------------------
// Messages reference: responses; Mark messages as read; Typing indicators
// ---------------------------------------------------------------------------

/** Body of a successful `POST /{phone-number-id}/messages`. */
export const SendMessageResponseSchema = z.looseObject({
  messaging_product: z.literal('whatsapp'),
  contacts: z
    .array(
      z.looseObject({
        input: z.string(),
        wa_id: z.string(),
      }),
    )
    .optional(),
  messages: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        /** Present for some message types, e.g. `"accepted"` or `"held_for_quality_assessment"`. */
        message_status: z.string().optional(),
      }),
    )
    .min(1),
});

/** A send response as Meta returned it. */
export type SendMessageResponse = z.output<typeof SendMessageResponseSchema>;

/**
 * Mark a received message as read, which also marks every earlier message in the
 * conversation read. `typing_indicator` additionally shows "typing…" to the user
 * until the next message is sent, or for up to 25 seconds.
 */
export const MarkReadRequestSchema = z.looseObject({
  messaging_product: z.literal('whatsapp'),
  status: z.literal('read'),
  /** Id of the received message (`wamid.…`). */
  message_id: z.string().min(1),
  typing_indicator: z.looseObject({ type: z.literal('text') }).optional(),
});

/** A mark-as-read request in Meta's wire format. */
export type MarkReadRequest = z.input<typeof MarkReadRequestSchema>;
