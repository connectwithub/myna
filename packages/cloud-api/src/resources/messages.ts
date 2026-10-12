import { UnexpectedResponseError } from '../errors/errors.js';
import { SuccessResponseSchema } from '../schemas/common.js';
import {
  type ContactsMessage,
  MarkReadRequestSchema,
  type OutboundMessage,
  OutboundMessageSchema,
  type SendMessageResponse,
  SendMessageResponseSchema,
  type SendTarget,
  type TemplateMessage,
} from '../schemas/messages.js';
import type { GraphTransport } from '../transport/transport.js';
import { parseOrThrow } from './shared.js';

/** What a successful send returns. */
export interface SentMessage {
  /** Meta's message id (`wamid.…`). Status webhooks for this message carry it. */
  id: string;
  /**
   * The recipient's WhatsApp id as Meta resolved it, for a message sent to `to`.
   * Meta reports none for a message sent to `recipient`.
   */
  waId: string | undefined;
  /**
   * The business-scoped user id the message was sent to, as Meta reports it for a
   * message sent to `recipient`. Meta reports none for a message sent to `to`.
   */
  userId: string | undefined;
  /** Meta's acceptance state for message types that report one. */
  messageStatus: string | undefined;
  /** The response body as Meta sent it. */
  response: SendMessageResponse;
}

/**
 * Fields every send helper takes: the recipient, by phone number in `to` or by
 * business-scoped user id in `recipient` (exactly one, see {@link SendTarget}),
 * and the optional reply and callback data.
 */
export type SendInputBase = SendTarget & {
  /** Message id to quote as a reply. */
  replyTo?: string | undefined;
  /** Echoed back in status webhooks for this message. At most 512 characters. */
  callbackData?: string | undefined;
};

/**
 * Where media comes from: the `id` of media uploaded to this phone number
 * (preferred), or a public `https:` `link` that Meta downloads. Exactly one.
 */
export type MediaRef =
  | {
      /** Id of media uploaded to this phone number. */
      id: string;
      /** Not allowed together with `id`. */
      link?: undefined;
    }
  | {
      /** Public `https:` URL Meta downloads the media from when it sends the message. */
      link: string;
      /** Not allowed together with `link`. */
      id?: undefined;
    };

/** Input for {@link MessagesApi.sendText}. */
export type SendTextInput = SendInputBase & {
  /** Message text, up to 4096 characters. */
  body: string;
  /** Render a preview for the first URL in the body. Default false. */
  previewUrl?: boolean | undefined;
};

/** The header variable of a template: text, media by id or link, or a location. */
export type TemplateHeaderInput =
  | {
      /** A text header with one variable. */
      type: 'text';
      /** Value of the header variable. */
      text: string;
      /** The variable's name, for a template with named parameters. */
      parameterName?: string | undefined;
    }
  | ({
      /** An image header. */
      type: 'image';
    } & MediaRef)
  | ({
      /** A video header. */
      type: 'video';
    } & MediaRef)
  | ({
      /** A document header. */
      type: 'document';
      /** File name the recipient sees. */
      filename?: string | undefined;
    } & MediaRef)
  | {
      /** A location header. */
      type: 'location';
      /** Decimal degrees, -90 to 90. */
      latitude: number;
      /** Decimal degrees, -180 to 180. */
      longitude: number;
      /** Name of the place. */
      name?: string | undefined;
      /** Address of the place. */
      address?: string | undefined;
    };

/**
 * A value for one of the template's buttons. `index` is the button's position
 * among all of the template's buttons, counted from 0, so buttons that take no
 * value are still counted.
 */
export type TemplateButtonInput =
  | {
      /** A quick-reply button. */
      type: 'quick_reply';
      /** Position among the template's buttons, from 0. */
      index: number;
      /** Comes back in the webhook when the button is tapped. Without it the tap arrives empty. */
      payload: string;
    }
  | {
      /** A URL button whose URL ends in a variable. */
      type: 'url';
      /** Position among the template's buttons, from 0. */
      index: number;
      /** Value of the URL variable, percent-encoded where needed. */
      text: string;
      /** The variable's name, for a template with named parameters. */
      parameterName?: string | undefined;
    }
  | {
      /** A copy-code button. */
      type: 'copy_code';
      /** Position among the template's buttons, from 0. */
      index: number;
      /** The code the button copies. */
      couponCode: string;
    }
  | {
      /** A button that opens a flow. */
      type: 'flow';
      /** Position among the template's buttons, from 0. */
      index: number;
      /** Opaque token that identifies this flow session in the completion webhook. */
      flowToken: string;
      /** Input data for the flow's first screen. */
      flowActionData?: Readonly<Record<string, unknown>> | undefined;
    };

/**
 * Input for {@link MessagesApi.sendTemplate}. Fill the variables with `header`,
 * `body` and `buttons`, or pass Meta's `components` array as is (for parameter
 * types the helper does not build, such as `currency` and `date_time`); not both.
 */
export type SendTemplateInput = SendInputBase & {
  /** Name of an approved template. */
  name: string;
  /** Language and locale code of an approved translation, e.g. `en_US`. */
  language: string;
} & (
    | {
        /** Value of the header variable, when the header has one. */
        header?: TemplateHeaderInput | undefined;
        /**
         * Values of the body variables: a list in order for a positional template
         * (`{{1}}`, `{{2}}`), or an object keyed by name for a named one. Never both.
         */
        body?: ReadonlyArray<string> | Readonly<Record<string, string>> | undefined;
        /** Values for the buttons that take one. */
        buttons?: ReadonlyArray<TemplateButtonInput> | undefined;
        /** Not allowed together with `header`, `body` or `buttons`. */
        components?: undefined;
      }
    | {
        /** Meta's `components` array, sent as given. */
        components: NonNullable<TemplateMessage['template']['components']>;
        /** Not allowed together with `components`. */
        header?: undefined;
        /** Not allowed together with `components`. */
        body?: undefined;
        /** Not allowed together with `components`. */
        buttons?: undefined;
      }
  );

/** Input for {@link MessagesApi.sendImage}: a JPEG or PNG. */
export type SendImageInput = SendInputBase &
  MediaRef & {
    /** Caption under the image, up to 1024 characters. */
    caption?: string | undefined;
  };

/** Input for {@link MessagesApi.sendVideo}. */
export type SendVideoInput = SendInputBase &
  MediaRef & {
    /** Caption under the video, up to 1024 characters. */
    caption?: string | undefined;
  };

/** Input for {@link MessagesApi.sendDocument}. */
export type SendDocumentInput = SendInputBase &
  MediaRef & {
    /** Caption under the document, up to 1024 characters. */
    caption?: string | undefined;
    /** File name the recipient sees; its extension picks the icon. */
    filename?: string | undefined;
  };

/** Input for {@link MessagesApi.sendAudio}. Audio takes no caption. */
export type SendAudioInput = SendInputBase &
  MediaRef & {
    /** Send as a voice message. The file must be Ogg with the Opus codec. */
    voice?: boolean | undefined;
  };

/** Input for {@link MessagesApi.sendSticker}: a WebP image. Stickers take no caption. */
export type SendStickerInput = SendInputBase & MediaRef;

/** Header of a reply-buttons or CTA URL message: text, or media by id or link. */
export type InteractiveHeaderInput =
  | {
      /** A text header. */
      type: 'text';
      /** Header text, up to 60 characters. */
      text: string;
    }
  | ({
      /** An image, video or document header. */
      type: 'image' | 'video' | 'document';
    } & MediaRef);

/** Input for {@link MessagesApi.sendReplyButtons}. */
export type SendReplyButtonsInput = SendInputBase & {
  /** Message text, up to 1024 characters. */
  body: string;
  /** One to three buttons, with distinct ids and titles. */
  buttons: ReadonlyArray<{
    /** Comes back in the reply webhook, up to 256 characters. */
    id: string;
    /** Button label, up to 20 characters. */
    title: string;
  }>;
  /** Optional header. */
  header?: InteractiveHeaderInput | undefined;
  /** Footer text, up to 60 characters. */
  footer?: string | undefined;
};

/** Input for {@link MessagesApi.sendList}. */
export type SendListInput = SendInputBase & {
  /** Message text, up to 4096 characters. */
  body: string;
  /** Label of the button that opens the list, up to 20 characters. */
  buttonText: string;
  /** Up to 10 sections, with at most 10 rows across all of them. */
  sections: ReadonlyArray<{
    /** Section title, up to 24 characters. Required when there is more than one section. */
    title?: string | undefined;
    /** At least one row. */
    rows: ReadonlyArray<{
      /** Comes back in the reply webhook, up to 200 characters. Distinct across the list. */
      id: string;
      /** Row title, up to 24 characters. */
      title: string;
      /** Row description, up to 72 characters. */
      description?: string | undefined;
    }>;
  }>;
  /** Header text, up to 60 characters. A list takes a text header only. */
  header?: string | undefined;
  /** Footer text, up to 60 characters. */
  footer?: string | undefined;
};

/** Input for {@link MessagesApi.sendCtaUrl}. */
export type SendCtaUrlInput = SendInputBase & {
  /** Message text, up to 1024 characters. */
  body: string;
  /** Button label, up to 20 characters. */
  displayText: string;
  /** The `https:` URL the button opens. */
  url: string;
  /** Optional header. */
  header?: InteractiveHeaderInput | undefined;
  /** Footer text, up to 60 characters. */
  footer?: string | undefined;
};

/** Input for {@link MessagesApi.sendReaction}. The reaction names its message, so it takes no `replyTo`. */
export type SendReactionInput = SendTarget & {
  /** Echoed back in status webhooks for this message. At most 512 characters. */
  callbackData?: string | undefined;
  /** Id of the message to react to. */
  messageId: string;
  /** The emoji. An empty string removes an earlier reaction. */
  emoji: string;
};

/** Input for {@link MessagesApi.sendLocation}. */
export type SendLocationInput = SendInputBase & {
  /** Decimal degrees, -90 to 90. */
  latitude: number;
  /** Decimal degrees, -180 to 180. */
  longitude: number;
  /** Name of the place. */
  name?: string | undefined;
  /** Address of the place. */
  address?: string | undefined;
};

/** Input for {@link MessagesApi.sendContacts}. */
export type SendContactsInput = SendInputBase & {
  /**
   * Contact cards in Meta's format. Each needs `name.formatted_name`; every
   * other field (phones, emails, addresses, org, urls, birthday) is sent as given.
   */
  contacts: ContactsMessage['contacts'];
};

/** Input for {@link MessagesApi.markRead}. */
export interface MarkReadInput {
  /** Id of the received message (`wamid.…`). Earlier messages in the chat are marked read too. */
  messageId: string;
  /** Also show "typing…" until the next message is sent, or for up to 25 seconds. */
  typingIndicator?: boolean | undefined;
}

/** Sends messages from one phone number, and marks received messages as read. */
export class MessagesApi {
  readonly #transport: GraphTransport;
  readonly #phoneNumberId: string;

  constructor(transport: GraphTransport, phoneNumberId: string) {
    this.#transport = transport;
    this.#phoneNumberId = phoneNumberId;
  }

  get #path(): string {
    return `/${encodeURIComponent(this.#phoneNumberId)}/messages`;
  }

  /**
   * Send any outbound message in Meta's wire format. The payload is validated
   * before anything goes over the network, including that it names exactly one
   * of `to` and `recipient`.
   *
   * Not retried on network failure: Meta has no idempotency key for sends, so a
   * dropped connection may or may not have delivered. See `NetworkError.deliveryUnknown`.
   */
  async send(message: OutboundMessage): Promise<SentMessage> {
    const payload = parseOrThrow(OutboundMessageSchema, message, 'Invalid outbound message');
    const response = await this.#transport.request({
      method: 'POST',
      path: this.#path,
      body: payload,
      schema: SendMessageResponseSchema,
      idempotent: false,
    });
    const first = response.messages[0];
    if (!first) {
      // Unreachable: the schema requires one entry. Kept so the types stay honest.
      throw new UnexpectedResponseError('Send response had no message id', {
        httpStatus: 200,
        responseBody: response,
      });
    }
    return {
      id: first.id,
      waId: response.contacts?.[0]?.wa_id,
      userId: response.contacts?.[0]?.user_id,
      messageStatus: first.message_status,
      response,
    };
  }

  /** Send a plain text message. Only allowed inside the 24-hour customer service window. */
  sendText(input: SendTextInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'text',
      text: {
        body: input.body,
        ...(input.previewUrl === undefined ? {} : { preview_url: input.previewUrl }),
      },
    });
  }

  /**
   * Send an approved template, the only kind of message allowed outside the
   * 24-hour customer service window. Components go out in the order header,
   * body, buttons, each button with its `index`.
   *
   * One-tap, zero-tap and copy-code authentication templates must go to `to`:
   * Meta refuses them by `recipient` with error 131062 (a `RecipientError`).
   * Myna does not know a template's category when sending, so it leaves that
   * check to Meta.
   *
   * ```ts
   * await wa.messages.sendTemplate({
   *   to: '15551234567',
   *   name: 'order_confirmation',
   *   language: 'en_US',
   *   body: { first_name: 'Jessica', order_number: 'SKBUP2-4CPIG9' },
   *   buttons: [{ type: 'quick_reply', index: 0, payload: 'track-order' }],
   * });
   * ```
   */
  sendTemplate(input: SendTemplateInput): Promise<SentMessage> {
    const components = input.components ?? templateComponents(input);
    return this.send({
      ...envelope(input),
      type: 'template',
      template: {
        name: input.name,
        language: { code: input.language },
        ...(input.components === undefined && components.length === 0 ? {} : { components }),
      },
    });
  }

  /** Send an image (JPEG or PNG) by media id or link, with an optional caption. */
  sendImage(input: SendImageInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'image',
      image: { ...mediaSource(input), ...optional('caption', input.caption) },
    });
  }

  /** Send a video by media id or link, with an optional caption. */
  sendVideo(input: SendVideoInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'video',
      video: { ...mediaSource(input), ...optional('caption', input.caption) },
    });
  }

  /** Send a document by media id or link, with an optional caption and file name. */
  sendDocument(input: SendDocumentInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'document',
      document: {
        ...mediaSource(input),
        ...optional('caption', input.caption),
        ...optional('filename', input.filename),
      },
    });
  }

  /** Send audio by media id or link; `voice: true` sends an Ogg/Opus file as a voice message. */
  sendAudio(input: SendAudioInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'audio',
      audio: { ...mediaSource(input), ...optional('voice', input.voice) },
    });
  }

  /** Send a sticker (WebP) by media id or link. */
  sendSticker(input: SendStickerInput): Promise<SentMessage> {
    return this.send({ ...envelope(input), type: 'sticker', sticker: mediaSource(input) });
  }

  /** Send a message with one to three reply buttons. A tap comes back with the button's `id`. */
  sendReplyButtons(input: SendReplyButtonsInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'interactive',
      interactive: {
        type: 'button',
        ...optional('header', input.header && interactiveHeader(input.header)),
        body: { text: input.body },
        ...optional('footer', input.footer === undefined ? undefined : { text: input.footer }),
        action: {
          buttons: input.buttons.map((button) => ({
            type: 'reply' as const,
            reply: { id: button.id, title: button.title },
          })),
        },
      },
    });
  }

  /** Send a list message: a button that opens up to 10 rows in sections. A choice comes back with the row's `id`. */
  sendList(input: SendListInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'interactive',
      interactive: {
        type: 'list',
        ...optional(
          'header',
          input.header === undefined ? undefined : { type: 'text' as const, text: input.header },
        ),
        body: { text: input.body },
        ...optional('footer', input.footer === undefined ? undefined : { text: input.footer }),
        action: {
          button: input.buttonText,
          sections: input.sections.map((section) => ({
            ...optional('title', section.title),
            rows: section.rows.map((row) => ({
              id: row.id,
              title: row.title,
              ...optional('description', row.description),
            })),
          })),
        },
      },
    });
  }

  /** Send a message with one button that opens an `https:` URL. */
  sendCtaUrl(input: SendCtaUrlInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        ...optional('header', input.header && interactiveHeader(input.header)),
        body: { text: input.body },
        ...optional('footer', input.footer === undefined ? undefined : { text: input.footer }),
        action: {
          name: 'cta_url',
          parameters: { display_text: input.displayText, url: input.url },
        },
      },
    });
  }

  /** React to a message with an emoji, or remove an earlier reaction with an empty `emoji`. */
  sendReaction(input: SendReactionInput): Promise<SentMessage> {
    return this.send({
      ...envelope({ ...target(input), callbackData: input.callbackData }),
      type: 'reaction',
      reaction: { message_id: input.messageId, emoji: input.emoji },
    });
  }

  /** Send a location pin. */
  sendLocation(input: SendLocationInput): Promise<SentMessage> {
    return this.send({
      ...envelope(input),
      type: 'location',
      location: {
        latitude: input.latitude,
        longitude: input.longitude,
        ...optional('name', input.name),
        ...optional('address', input.address),
      },
    });
  }

  /** Send one or more contact cards. */
  sendContacts(input: SendContactsInput): Promise<SentMessage> {
    return this.send({ ...envelope(input), type: 'contacts', contacts: input.contacts });
  }

  /**
   * Mark a received message as read (blue ticks), and optionally show a typing
   * indicator. Safe to repeat, so it is retried like a read.
   */
  async markRead(input: MarkReadInput): Promise<void> {
    const payload = parseOrThrow(
      MarkReadRequestSchema,
      {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: input.messageId,
        ...(input.typingIndicator === true ? { typing_indicator: { type: 'text' } } : {}),
      },
      'Invalid mark-as-read request',
    );
    const response = await this.#transport.request({
      method: 'POST',
      path: this.#path,
      body: payload,
      schema: SuccessResponseSchema,
      idempotent: true,
    });
    if (!response.success) {
      throw new UnexpectedResponseError('Mark as read was not acknowledged', {
        httpStatus: 200,
        responseBody: response,
      });
    }
  }
}

/** The fields every send shares, with `context` and callback data only when given. */
function envelope(input: SendInputBase) {
  return {
    messaging_product: 'whatsapp' as const,
    recipient_type: 'individual' as const,
    ...target(input),
    ...optional('context', input.replyTo === undefined ? undefined : { message_id: input.replyTo }),
    ...optional('biz_opaque_callback_data', input.callbackData),
  };
}

/**
 * `to` and `recipient` as given. The input type allows exactly one of them; a
 * caller that gets around it keeps both, or neither, for `send` to refuse.
 */
function target(input: SendTarget): SendTarget {
  if (input.to !== undefined) return { to: input.to, ...optional('recipient', input.recipient) };
  return { recipient: input.recipient };
}

/** `{ [key]: value }`, or nothing when the value is undefined. */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** `id` or `link`, whichever was given. The schema rejects both and neither. */
function mediaSource(ref: { id?: string | undefined; link?: string | undefined }) {
  return { ...optional('id', ref.id), ...optional('link', ref.link) };
}

function interactiveHeader(header: InteractiveHeaderInput) {
  switch (header.type) {
    case 'text':
      return { type: 'text' as const, text: header.text };
    case 'image':
      return { type: 'image' as const, image: mediaSource(header) };
    case 'video':
      return { type: 'video' as const, video: mediaSource(header) };
    case 'document':
      return { type: 'document' as const, document: mediaSource(header) };
  }
}

type TemplateComponents = NonNullable<TemplateMessage['template']['components']>;

/** Header, body and button components from the helper's input, in that order. */
function templateComponents(input: {
  header?: TemplateHeaderInput | undefined;
  body?: ReadonlyArray<string> | Readonly<Record<string, string>> | undefined;
  buttons?: ReadonlyArray<TemplateButtonInput> | undefined;
}): TemplateComponents {
  const components: TemplateComponents = [];
  if (input.header !== undefined) {
    components.push({ type: 'header', parameters: [templateHeaderParameter(input.header)] });
  }
  const body = templateBodyParameters(input.body);
  if (body.length > 0) components.push({ type: 'body', parameters: body });
  for (const button of input.buttons ?? []) components.push(templateButton(button));
  return components;
}

function templateHeaderParameter(header: TemplateHeaderInput) {
  switch (header.type) {
    case 'text':
      return {
        type: 'text' as const,
        ...optional('parameter_name', header.parameterName),
        text: header.text,
      };
    case 'image':
      return { type: 'image' as const, image: mediaSource(header) };
    case 'video':
      return { type: 'video' as const, video: mediaSource(header) };
    case 'document':
      return {
        type: 'document' as const,
        document: { ...mediaSource(header), ...optional('filename', header.filename) },
      };
    case 'location':
      return {
        type: 'location' as const,
        location: {
          latitude: header.latitude,
          longitude: header.longitude,
          ...optional('name', header.name),
          ...optional('address', header.address),
        },
      };
  }
}

function templateBodyParameters(
  body: ReadonlyArray<string> | Readonly<Record<string, string>> | undefined,
) {
  if (body === undefined) return [];
  if (isList(body)) return body.map((text) => ({ type: 'text' as const, text }));
  return Object.entries(body).map(([name, text]) => ({
    type: 'text' as const,
    parameter_name: name,
    text,
  }));
}

function isList(
  body: ReadonlyArray<string> | Readonly<Record<string, string>>,
): body is ReadonlyArray<string> {
  return Array.isArray(body);
}

function templateButton(button: TemplateButtonInput) {
  // Meta's examples send the index as a string; the schema accepts a number too.
  const base = { type: 'button' as const, sub_type: button.type, index: String(button.index) };
  switch (button.type) {
    case 'quick_reply':
      return { ...base, parameters: [{ type: 'payload' as const, payload: button.payload }] };
    case 'url':
      return {
        ...base,
        parameters: [
          {
            type: 'text' as const,
            ...optional('parameter_name', button.parameterName),
            text: button.text,
          },
        ],
      };
    case 'copy_code':
      return {
        ...base,
        parameters: [{ type: 'coupon_code' as const, coupon_code: button.couponCode }],
      };
    case 'flow':
      return {
        ...base,
        parameters: [
          {
            type: 'action' as const,
            action: {
              flow_token: button.flowToken,
              ...optional('flow_action_data', button.flowActionData),
            },
          },
        ],
      };
  }
}
