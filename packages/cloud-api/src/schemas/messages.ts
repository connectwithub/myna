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
  /** Id of the message to quote (`wamid.…`). */
  message_id: z.string().min(1),
});

const envelope = {
  /** Always `whatsapp`. */
  messaging_product: z.literal('whatsapp'),
  /** `individual`, the only recipient type the Cloud API sends to. */
  recipient_type: z.literal('individual').optional(),
  /** The recipient's phone number in international format, or WhatsApp id. */
  to: RecipientSchema,
  /** Quote an earlier message, shown as a reply bubble. */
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
  /** `text`. */
  type: z.literal('text'),
  /** The message text. */
  text: z.looseObject({
    /** Up to `LIMITS.textBody` characters. */
    body: z.string().min(1).max(LIMITS.textBody),
    /** Render a preview for the first URL in the body. */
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
  .looseObject({
    ...mediaSource,
    /** Text under the media, up to `LIMITS.caption` characters. */
    caption: z.string().max(LIMITS.caption).optional(),
  })
  .refine(hasOneSource, ONE_SOURCE);

/** An image message: JPEG or PNG, with an optional caption. */
export const ImageMessageSchema = z.looseObject({
  ...envelope,
  /** `image`. */
  type: z.literal('image'),
  /** The image, by `id` or `link`. */
  image: CaptionedMediaSchema,
});

/** A video message, with an optional caption. */
export const VideoMessageSchema = z.looseObject({
  ...envelope,
  /** `video`. */
  type: z.literal('video'),
  /** The video, by `id` or `link`. */
  video: CaptionedMediaSchema,
});

/** A document message. `filename` sets the name and icon the recipient sees. */
export const DocumentMessageSchema = z.looseObject({
  ...envelope,
  /** `document`. */
  type: z.literal('document'),
  /** The document, by `id` or `link`. */
  document: z
    .looseObject({
      ...mediaSource,
      /** Text under the document, up to `LIMITS.caption` characters. */
      caption: z.string().max(LIMITS.caption).optional(),
      /** File name the recipient sees; its extension picks the icon. */
      filename: z.string().min(1).optional(),
    })
    .refine(hasOneSource, ONE_SOURCE),
});

/** An audio message. `voice: true` sends an Ogg/Opus file as a voice message. No caption. */
export const AudioMessageSchema = z.looseObject({
  ...envelope,
  /** `audio`. */
  type: z.literal('audio'),
  /** The audio, by `id` or `link`. */
  audio: z
    .looseObject({
      ...mediaSource,
      /** Send an Ogg/Opus file as a voice message. */
      voice: z.boolean().optional(),
    })
    .refine(hasOneSource, ONE_SOURCE),
});

/** A sticker message: a WebP image. No caption. */
export const StickerMessageSchema = z.looseObject({
  ...envelope,
  /** `sticker`. */
  type: z.literal('sticker'),
  /** The sticker, by `id` or `link`. */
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
  /** Decimal degrees, -90 to 90. */
  latitude: coordinate(90, 'a latitude'),
  /** Decimal degrees, -180 to 180. */
  longitude: coordinate(180, 'a longitude'),
  /** Name of the place. */
  name: z.string().optional(),
  /** Address of the place. */
  address: z.string().optional(),
});

/** A location pin. */
export const LocationMessageSchema = z.looseObject({
  ...envelope,
  /** `location`. */
  type: z.literal('location'),
  /** The place. */
  location: LocationObjectSchema,
});

// ---------------------------------------------------------------------------
// Template fundamentals; Template components (sending)
// ---------------------------------------------------------------------------

const TemplateTextParameterSchema = z.looseObject({
  /** `text`. */
  type: z.literal('text'),
  /** The variable's value. */
  text: z.string().min(1),
  /** Set for a template with named parameters; left out for positional ones. */
  parameter_name: z.string().min(1).optional(),
});

const templateHeaderParameters = {
  text: TemplateTextParameterSchema,
  image: z.looseObject({
    /** `image`. */
    type: z.literal('image'),
    /** The header image, by `id` or `link`. */
    image: MediaObjectSchema,
  }),
  video: z.looseObject({
    /** `video`. */
    type: z.literal('video'),
    /** The header video, by `id` or `link`. */
    video: MediaObjectSchema,
  }),
  document: z.looseObject({
    /** `document`. */
    type: z.literal('document'),
    /** The header document, by `id` or `link`. */
    document: z
      .looseObject({
        ...mediaSource,
        /** File name the recipient sees. */
        filename: z.string().min(1).optional(),
      })
      .refine(hasOneSource, ONE_SOURCE),
  }),
  location: z.looseObject({
    /** `location`. */
    type: z.literal('location'),
    /** The header location. */
    location: LocationObjectSchema,
  }),
};

const TemplateHeaderComponentSchema = z.looseObject({
  /** `header`. */
  type: z.literal('header'),
  /** The header's one value: text, media or a location. */
  parameters: z.array(openUnion('type', templateHeaderParameters)).min(1),
});

const TemplateBodyComponentSchema = z.looseObject({
  /** `body`. */
  type: z.literal('body'),
  /** The body variables' values, in order for a positional template. */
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
    /** `button`. */
    type: z.literal('button'),
    /** `quick_reply`. */
    sub_type: z.literal('quick_reply'),
    /** Position among the template's buttons, from 0. */
    index: ButtonIndexSchema,
    /** The payload the tap sends back. */
    parameters: z
      .array(
        z.looseObject({
          /** `payload`. */
          type: z.literal('payload'),
          /** Comes back in the webhook when the button is tapped. */
          payload: z.string().min(1),
        }),
      )
      .min(1),
  }),
  url: z.looseObject({
    /** `button`. */
    type: z.literal('button'),
    /** `url`. */
    sub_type: z.literal('url'),
    /** Position among the template's buttons, from 0. */
    index: ButtonIndexSchema,
    /** The value of the URL's variable. */
    parameters: z.array(TemplateTextParameterSchema).min(1),
  }),
  copy_code: z.looseObject({
    /** `button`. */
    type: z.literal('button'),
    /** `copy_code`. */
    sub_type: z.literal('copy_code'),
    /** Position among the template's buttons, from 0. */
    index: ButtonIndexSchema,
    /** The code the button copies. */
    parameters: z
      .array(
        z.looseObject({
          /** `coupon_code`. */
          type: z.literal('coupon_code'),
          /** The code. */
          coupon_code: z.string().min(1),
        }),
      )
      .min(1),
  }),
  flow: z.looseObject({
    /** `button`. */
    type: z.literal('button'),
    /** `flow`. */
    sub_type: z.literal('flow'),
    /** Position among the template's buttons, from 0. */
    index: ButtonIndexSchema,
    /** The flow session's token and first-screen data. */
    parameters: z
      .array(
        z.looseObject({
          /** `action`. */
          type: z.literal('action'),
          /** The flow's token and input. */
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
  /** `template`. */
  type: z.literal('template'),
  /** Which template to send, and the values of its variables. */
  template: z.looseObject({
    /** Name of an approved template. */
    name: z.string().min(1).max(LIMITS.templateName),
    /** The translation to send. */
    language: z.looseObject({
      /** Language and locale code of an approved translation, e.g. `en_US`. */
      code: z.string().min(1),
    }),
    /** Values for the header, body and buttons that take them. */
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
  /** `text`. */
  type: z.literal('text'),
  /** Header text, up to `LIMITS.interactiveHeaderText` characters. */
  text: z.string().min(1).max(LIMITS.interactiveHeaderText),
});

/** Header of a reply-buttons, CTA URL or flow message: text, or media by id or link. */
const InteractiveHeaderSchema = z.discriminatedUnion('type', [
  InteractiveTextHeaderSchema,
  z.looseObject({
    /** `image`. */
    type: z.literal('image'),
    /** The header image, by `id` or `link`. */
    image: MediaObjectSchema,
  }),
  z.looseObject({
    /** `video`. */
    type: z.literal('video'),
    /** The header video, by `id` or `link`. */
    video: MediaObjectSchema,
  }),
  z.looseObject({
    /** `document`. */
    type: z.literal('document'),
    /** The header document, by `id` or `link`. */
    document: MediaObjectSchema,
  }),
]);

function interactiveBody(max: number) {
  return z.looseObject({
    /** The message text. */
    text: z.string().min(1).max(max),
  });
}

const InteractiveFooterSchema = z.looseObject({
  /** Footer text, up to `LIMITS.interactiveFooter` characters. */
  text: z.string().min(1).max(LIMITS.interactiveFooter),
});

const ReplyButtonsSchema = z.looseObject({
  /** `button`: reply buttons. */
  type: z.literal('button'),
  /** Optional header: text or media. */
  header: InteractiveHeaderSchema.optional(),
  /** The message text, up to `LIMITS.interactiveBody` characters. */
  body: interactiveBody(LIMITS.interactiveBody),
  /** Optional footer. */
  footer: InteractiveFooterSchema.optional(),
  /** The buttons. */
  action: z.looseObject({
    /** One to `LIMITS.replyButtons` buttons, with distinct ids and titles. */
    buttons: z
      .array(
        z.looseObject({
          /** `reply`. */
          type: z.literal('reply'),
          /** The button's id and label. */
          reply: z.looseObject({
            /** Comes back in the reply webhook when the button is tapped. */
            id: z.string().min(1).max(LIMITS.replyButtonId),
            /** The button label. */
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
  /** `list`. */
  type: z.literal('list'),
  /** A list takes a text header only. */
  header: InteractiveTextHeaderSchema.optional(),
  /** The message text, up to `LIMITS.listBody` characters. */
  body: interactiveBody(LIMITS.listBody),
  /** Optional footer. */
  footer: InteractiveFooterSchema.optional(),
  /** The button and the rows it opens. */
  action: z.looseObject({
    /** Label of the button that opens the list. */
    button: z.string().min(1).max(LIMITS.listButtonText),
    /** Up to `LIMITS.listSections` sections, with `LIMITS.listRows` rows across all of them. */
    sections: z
      .array(
        z.looseObject({
          /** Required when the list has more than one section. */
          title: z.string().min(1).max(LIMITS.listSectionTitle).optional(),
          /** The section's rows, at least one. */
          rows: z
            .array(
              z.looseObject({
                /** Comes back in the reply webhook when the row is chosen. */
                id: z.string().min(1).max(LIMITS.listRowId),
                /** The row title. */
                title: z.string().min(1).max(LIMITS.listRowTitle),
                /** A line under the title. */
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
  /** `cta_url`. */
  type: z.literal('cta_url'),
  /** Optional header: text or media. */
  header: InteractiveHeaderSchema.optional(),
  /** The message text, up to `LIMITS.interactiveBody` characters. */
  body: interactiveBody(LIMITS.interactiveBody),
  /** Optional footer. */
  footer: InteractiveFooterSchema.optional(),
  /** The button. */
  action: z.looseObject({
    /** `cta_url`. */
    name: z.literal('cta_url'),
    /** The button's label and URL. */
    parameters: z.looseObject({
      /** The button label. */
      display_text: z.string().min(1).max(LIMITS.ctaUrlDisplayText),
      /** The `https:` URL the button opens. */
      url: HttpsUrlSchema,
    }),
  }),
});

const FlowSchema = z.looseObject({
  /** `flow`. */
  type: z.literal('flow'),
  /** Optional header: text or media. */
  header: InteractiveHeaderSchema.optional(),
  /** The message text. Meta documents no cap for a flow message body. */
  body: z.looseObject({
    /** The message text. */
    text: z.string().min(1),
  }),
  /** Optional footer. */
  footer: InteractiveFooterSchema.optional(),
  /** The flow to open. */
  action: z.looseObject({
    /** `flow`. */
    name: z.literal('flow'),
    /** Which flow, how it opens, and its first screen. */
    parameters: z
      .looseObject({
        /** Meta documents `"3"`. */
        flow_message_version: z.string().min(1),
        /** Name the flow by `flow_id` or by `flow_name`, not both. */
        flow_id: z.string().min(1).optional(),
        /** The flow's name, instead of `flow_id`. */
        flow_name: z.string().min(1).optional(),
        /** Label of the button that opens the flow. */
        flow_cta: z.string().min(1),
        /** Identifies this flow session in the completion webhook. */
        flow_token: z.string().min(1).optional(),
        /** `published` (the default) or `draft`, for testing an unpublished flow. */
        mode: z.enum(['draft', 'published']).optional(),
        /** `navigate` (the default) or `data_exchange`. */
        flow_action: z.enum(['navigate', 'data_exchange']).optional(),
        /** The first screen and its input, for `navigate`. */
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
  /** `interactive`. */
  type: z.literal('interactive'),
  /** The interactive content, discriminated on its own `type`. */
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
  /** `reaction`. */
  type: z.literal('reaction'),
  /** The message reacted to, and the emoji. */
  reaction: z.looseObject({
    /** Id of the message to react to. */
    message_id: z.string().min(1),
    /** The emoji, or an empty string to remove the reaction. */
    emoji: z.string(),
  }),
});

// ---------------------------------------------------------------------------
// Contacts messages
// ---------------------------------------------------------------------------

const ContactSchema = z.looseObject({
  /** The contact's name. */
  name: z.looseObject({
    /** The name the card shows. Required. */
    formatted_name: z.string().min(1),
    /** First name. */
    first_name: z.string().optional(),
    /** Last name. */
    last_name: z.string().optional(),
    /** Middle name. */
    middle_name: z.string().optional(),
    /** Name prefix, e.g. `Dr.`. */
    prefix: z.string().optional(),
    /** Name suffix, e.g. `Jr.`. */
    suffix: z.string().optional(),
  }),
  /** Postal addresses, in Meta's format. */
  addresses: z.array(z.looseObject({})).optional(),
  /** `YYYY-MM-DD`. */
  birthday: z.string().optional(),
  /** Email addresses. */
  emails: z
    .array(
      z.looseObject({
        /** The address. */
        email: z.string().optional(),
      }),
    )
    .optional(),
  /** Company, department and title, in Meta's format. */
  org: z.looseObject({}).optional(),
  /** Phone numbers. */
  phones: z
    .array(
      z.looseObject({
        /** The number. */
        phone: z.string().optional(),
      }),
    )
    .optional(),
  /** Websites. */
  urls: z
    .array(
      z.looseObject({
        /** The URL. */
        url: z.string().optional(),
      }),
    )
    .optional(),
});

/** One or more contact cards. Every field besides `name.formatted_name` passes through as given. */
export const ContactsMessageSchema = z.looseObject({
  ...envelope,
  /** `contacts`. */
  type: z.literal('contacts'),
  /** One to `LIMITS.contactsPerMessage` contact cards. */
  contacts: z.array(ContactSchema).min(1).max(LIMITS.contactsPerMessage),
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

/**
 * A text message in Meta's wire format.
 *
 * @useDeclaredType
 */
export type TextMessage = z.input<typeof TextMessageSchema>;
/** A template message in Meta's wire format. */
export type TemplateMessage = z.input<typeof TemplateMessageSchema>;
/** An image message in Meta's wire format. */
export type ImageMessage = z.input<typeof ImageMessageSchema>;
/**
 * A video message in Meta's wire format.
 *
 * @useDeclaredType
 */
export type VideoMessage = z.input<typeof VideoMessageSchema>;
/** A document message in Meta's wire format. */
export type DocumentMessage = z.input<typeof DocumentMessageSchema>;
/** An audio message in Meta's wire format. */
export type AudioMessage = z.input<typeof AudioMessageSchema>;
/**
 * A sticker message in Meta's wire format.
 *
 * @useDeclaredType
 */
export type StickerMessage = z.input<typeof StickerMessageSchema>;
/** An interactive message (reply buttons, list, CTA URL or flow) in Meta's wire format. */
export type InteractiveMessage = z.input<typeof InteractiveMessageSchema>;
/** A reaction message in Meta's wire format. */
export type ReactionMessage = z.input<typeof ReactionMessageSchema>;
/**
 * A location message in Meta's wire format.
 *
 * @useDeclaredType
 */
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
  /** Always `whatsapp`. */
  messaging_product: z.literal('whatsapp'),
  /** The recipient as sent and as Meta resolved it. */
  contacts: z
    .array(
      z.looseObject({
        /** The `to` of the request. */
        input: z.string(),
        /** The recipient's WhatsApp id. */
        wa_id: z.string(),
      }),
    )
    .optional(),
  /** The accepted message. */
  messages: z
    .array(
      z.looseObject({
        /** The message id (`wamid.…`). Status webhooks carry it. */
        id: z.string().min(1),
        /** Present for some message types, e.g. `"accepted"` or `"held_for_quality_assessment"`. */
        message_status: z.string().optional(),
      }),
    )
    .min(1),
});

/**
 * A send response as Meta returned it.
 *
 * @useDeclaredType
 */
export type SendMessageResponse = z.output<typeof SendMessageResponseSchema>;

/**
 * Mark a received message as read, which also marks every earlier message in the
 * conversation read. `typing_indicator` additionally shows "typing…" to the user
 * until the next message is sent, or for up to 25 seconds.
 */
export const MarkReadRequestSchema = z.looseObject({
  /** Always `whatsapp`. */
  messaging_product: z.literal('whatsapp'),
  /** `read`. */
  status: z.literal('read'),
  /** Id of the received message (`wamid.…`). */
  message_id: z.string().min(1),
  /** Show "typing…" to the user as well. */
  typing_indicator: z
    .looseObject({
      /** `text`. */
      type: z.literal('text'),
    })
    .optional(),
});

/**
 * A mark-as-read request in Meta's wire format.
 *
 * @useDeclaredType
 */
export type MarkReadRequest = z.input<typeof MarkReadRequestSchema>;
