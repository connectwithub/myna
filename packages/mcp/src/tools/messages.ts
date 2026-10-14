import {
  ContactsMessageSchema,
  LIMITS,
  type TemplateButtonInput,
  type TemplateHeaderInput,
  TemplateMessageSchema,
} from '@mynakit/cloud-api';
import * as z from 'zod';
import { defineTool } from '../registry.js';
import { SendResultSchema, sendSummary, toSendResult } from '../results.js';
import {
  InteractiveHeaderSchema,
  latitudeField,
  longitudeField,
  mediaFields,
  recipientFields,
  requireOneMedia,
  requireOneTarget,
  toInteractiveHeader,
  toMediaRef,
  toSendBase,
  toSendTarget,
} from './inputs.js';

// The pattern every tool follows, shown by send_text:
// 1. an input schema whose fields all have descriptions and take their caps from LIMITS, and
//    that refuses a call naming neither or both of `to` and `recipient`;
// 2. a mapper to the cloud-api helper's input, with an inferred return type for the type test;
// 3. the definition: hints from the tool table, `sends` for a tool that messages a recipient;
// 4. a handler that calls the helper and returns the structured result and a summary
//    that names what was sent, never its content.

/** The input of `send_text`. */
export const SendTextInputSchema = z
  .object({
    ...recipientFields,
    body: z
      .string()
      .min(1)
      .max(LIMITS.textBody)
      .describe(
        `The message text, at most ${LIMITS.textBody} characters. WhatsApp formatting such as *bold* works.`,
      ),
    previewUrl: z
      .boolean()
      .optional()
      .describe('Show a link preview for the first URL in the body. Default false.'),
  })
  .superRefine(requireOneTarget);

/** The input of `messages.sendText` for a `send_text` call. */
export function toSendTextInput(input: z.output<typeof SendTextInputSchema>) {
  return {
    ...toSendBase(input),
    body: input.body,
    ...(input.previewUrl === undefined ? {} : { previewUrl: input.previewUrl }),
  };
}

/** `send_text`: a free-form text message, allowed within 24 hours of the user's last message. */
export const sendTextTool = defineTool({
  name: 'send_text',
  toolset: 'messages',
  title: 'Send a text message',
  description:
    'Send a text message to one recipient. Free-form messages reach a user only within 24 hours of their last message to this number; outside that window use send_template. Acceptance is not delivery: delivered and read arrive as status webhooks.',
  input: SendTextInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendTextInput(input);
    const sent = await ctx.client.messages.sendText(request);
    return { structured: toSendResult(sent, request), summary: sendSummary('Text message', sent) };
  },
});

// ---------------------------------------------------------------------------
// send_template
// ---------------------------------------------------------------------------

const templateHeaderFields = {
  parameterName: z
    .string()
    .min(1)
    .optional()
    .describe('The variable’s name, for a template with named variables.'),
};

/** The header value of a `send_template` call: text, an image, video or document, or a location. */
export const TemplateHeaderSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text').describe('A text header with one variable.'),
    text: z.string().min(1).describe('Value of the header’s variable.'),
    ...templateHeaderFields,
  }),
  z
    .object({ type: z.literal('image').describe('An image header.'), ...mediaFields })
    .superRefine(requireOneMedia),
  z
    .object({ type: z.literal('video').describe('A video header.'), ...mediaFields })
    .superRefine(requireOneMedia),
  z
    .object({
      type: z.literal('document').describe('A document header.'),
      ...mediaFields,
      filename: z.string().min(1).optional().describe('File name the recipient sees.'),
    })
    .superRefine(requireOneMedia),
  z.object({
    type: z.literal('location').describe('A location header.'),
    latitude: latitudeField,
    longitude: longitudeField,
    name: z.string().min(1).optional().describe('Name of the place.'),
    address: z.string().min(1).optional().describe('Address of the place.'),
  }),
]);

const buttonIndex = z
  .number()
  .int()
  .min(0)
  .describe(
    'Position among all of the template’s buttons, counted from 0, including buttons that take no value.',
  );

/** A value for one of the template’s buttons. */
export const TemplateButtonSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('quick_reply').describe('A quick-reply button.'),
    index: buttonIndex,
    payload: z
      .string()
      .min(1)
      .describe(
        'Comes back in the webhook when the button is tapped; without it the tap arrives empty.',
      ),
  }),
  z.object({
    type: z.literal('url').describe('A URL button whose URL ends in a variable.'),
    index: buttonIndex,
    text: z.string().min(1).describe('Value of the URL variable, percent-encoded where needed.'),
    ...templateHeaderFields,
  }),
  z.object({
    type: z.literal('copy_code').describe('A copy-code button.'),
    index: buttonIndex,
    couponCode: z.string().min(1).describe('The code the button copies.'),
  }),
  z.object({
    type: z.literal('flow').describe('A button that opens a flow.'),
    index: buttonIndex,
    flowToken: z
      .string()
      .min(1)
      .describe('Opaque token that identifies this flow session in the completion webhook.'),
    flowActionData: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('Input data for the flow’s first screen.'),
  }),
]);

/** The input of `send_template`. */
export const SendTemplateInputSchema = z
  .object({
    ...recipientFields,
    name: z
      .string()
      .min(1)
      .max(LIMITS.templateName)
      .describe('Name of an approved template, exactly as list_templates shows it.'),
    language: z
      .string()
      .min(1)
      .describe('Language and locale code of an approved translation, e.g. en_US.'),
    header: TemplateHeaderSchema.optional().describe(
      'Value of the header variable, when the template’s header has one (text, media or location).',
    ),
    body: z
      .union([z.array(z.string()), z.record(z.string(), z.string())])
      .optional()
      .describe(
        'Values of the body variables: a list in order for a template with {{1}}, {{2}}, or an object keyed by variable name for a named template. Never both.',
      ),
    buttons: z
      .array(TemplateButtonSchema)
      .optional()
      .describe('Values for the buttons that take one, each with its position in the template.'),
    components: TemplateMessageSchema.shape.template.shape.components.describe(
      'Meta’s components array, sent as given, for parameter types header, body and buttons do not build (currency, date_time). Not allowed together with header, body or buttons.',
    ),
  })
  .superRefine((value, ctx) => {
    if (
      value.components !== undefined &&
      (value.header !== undefined || value.body !== undefined || value.buttons !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['components'],
        message: 'Give either components, or header, body and buttons; not both.',
      });
    }
  })
  .superRefine(requireOneTarget);

/** A tool’s template header as cloud-api’s {@link TemplateHeaderInput}. */
export function toTemplateHeader(
  header: z.output<typeof TemplateHeaderSchema>,
): TemplateHeaderInput {
  switch (header.type) {
    case 'text':
      return {
        type: 'text',
        text: header.text,
        ...(header.parameterName === undefined ? {} : { parameterName: header.parameterName }),
      };
    case 'image':
      return { type: 'image', ...toMediaRef(header, ['header']) };
    case 'video':
      return { type: 'video', ...toMediaRef(header, ['header']) };
    case 'document':
      return {
        type: 'document',
        ...toMediaRef(header, ['header']),
        ...(header.filename === undefined ? {} : { filename: header.filename }),
      };
    case 'location':
      return {
        type: 'location',
        latitude: header.latitude,
        longitude: header.longitude,
        ...(header.name === undefined ? {} : { name: header.name }),
        ...(header.address === undefined ? {} : { address: header.address }),
      };
  }
}

/** A tool’s template button as cloud-api’s {@link TemplateButtonInput}. */
export function toTemplateButton(
  button: z.output<typeof TemplateButtonSchema>,
): TemplateButtonInput {
  switch (button.type) {
    case 'quick_reply':
      return { type: 'quick_reply', index: button.index, payload: button.payload };
    case 'url':
      return {
        type: 'url',
        index: button.index,
        text: button.text,
        ...(button.parameterName === undefined ? {} : { parameterName: button.parameterName }),
      };
    case 'copy_code':
      return { type: 'copy_code', index: button.index, couponCode: button.couponCode };
    case 'flow':
      return {
        type: 'flow',
        index: button.index,
        flowToken: button.flowToken,
        ...(button.flowActionData === undefined ? {} : { flowActionData: button.flowActionData }),
      };
  }
}

/** The input of `messages.sendTemplate` for a `send_template` call. */
export function toSendTemplateInput(input: z.output<typeof SendTemplateInputSchema>) {
  const base = { ...toSendBase(input), name: input.name, language: input.language };
  if (input.components !== undefined) return { ...base, components: input.components };
  return {
    ...base,
    ...(input.header === undefined ? {} : { header: toTemplateHeader(input.header) }),
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.buttons === undefined ? {} : { buttons: input.buttons.map(toTemplateButton) }),
  };
}

/** `send_template`: an approved template, the only message allowed outside the 24-hour window. */
export const sendTemplateTool = defineTool({
  name: 'send_template',
  toolset: 'messages',
  title: 'Send a template message',
  description:
    'Send an approved message template by name and language, filling its variables with header, body and buttons (or Meta’s components array). Templates are the only messages allowed outside the 24-hour window, and Meta may charge for them by category; check list_templates for the exact name and language. Name the recipient in to (a phone number) or recipient (a business-scoped user id), exactly one; one-tap, zero-tap and copy-code authentication templates need to, because Meta refuses them by recipient with error 131062.',
  input: SendTemplateInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendTemplateInput(input);
    const sent = await ctx.client.messages.sendTemplate(request);
    return {
      structured: toSendResult(sent, request),
      summary: sendSummary(`Template ${input.name} (${input.language})`, sent),
    };
  },
});

// ---------------------------------------------------------------------------
// Media messages
// ---------------------------------------------------------------------------

const captionField = z
  .string()
  .max(LIMITS.caption)
  .optional()
  .describe(`Caption under the media, at most ${LIMITS.caption} characters.`);

/** The input of `send_image`. */
export const SendImageInputSchema = z
  .object({ ...recipientFields, ...mediaFields, caption: captionField })
  .superRefine(requireOneMedia)
  .superRefine(requireOneTarget);

/** The input of `messages.sendImage` for a `send_image` call. */
export function toSendImageInput(input: z.output<typeof SendImageInputSchema>) {
  return {
    ...toSendBase(input),
    ...toMediaRef(input),
    ...(input.caption === undefined ? {} : { caption: input.caption }),
  };
}

/** `send_image`: an image by media id or public https link. */
export const sendImageTool = defineTool({
  name: 'send_image',
  toolset: 'messages',
  title: 'Send an image',
  description:
    'Send a JPEG or PNG image, by the id of media uploaded to this number or by a public https link, with an optional caption. Free-form media reaches a user only within 24 hours of their last message to this number.',
  input: SendImageInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendImageInput(input);
    const sent = await ctx.client.messages.sendImage(request);
    return { structured: toSendResult(sent, request), summary: sendSummary('Image', sent) };
  },
});

/** The input of `send_video`. */
export const SendVideoInputSchema = z
  .object({ ...recipientFields, ...mediaFields, caption: captionField })
  .superRefine(requireOneMedia)
  .superRefine(requireOneTarget);

/** The input of `messages.sendVideo` for a `send_video` call. */
export function toSendVideoInput(input: z.output<typeof SendVideoInputSchema>) {
  return {
    ...toSendBase(input),
    ...toMediaRef(input),
    ...(input.caption === undefined ? {} : { caption: input.caption }),
  };
}

/** `send_video`: a video by media id or public https link. */
export const sendVideoTool = defineTool({
  name: 'send_video',
  toolset: 'messages',
  title: 'Send a video',
  description:
    'Send an H.264 MP4 or 3GPP video, by the id of media uploaded to this number or by a public https link, with an optional caption. Free-form media reaches a user only within 24 hours of their last message to this number.',
  input: SendVideoInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendVideoInput(input);
    const sent = await ctx.client.messages.sendVideo(request);
    return { structured: toSendResult(sent, request), summary: sendSummary('Video', sent) };
  },
});

/** The input of `send_document`. */
export const SendDocumentInputSchema = z
  .object({
    ...recipientFields,
    ...mediaFields,
    caption: captionField,
    filename: z
      .string()
      .min(1)
      .optional()
      .describe('File name the recipient sees; its extension picks the icon.'),
  })
  .superRefine(requireOneMedia)
  .superRefine(requireOneTarget);

/** The input of `messages.sendDocument` for a `send_document` call. */
export function toSendDocumentInput(input: z.output<typeof SendDocumentInputSchema>) {
  return {
    ...toSendBase(input),
    ...toMediaRef(input),
    ...(input.caption === undefined ? {} : { caption: input.caption }),
    ...(input.filename === undefined ? {} : { filename: input.filename }),
  };
}

/** `send_document`: a document by media id or public https link. */
export const sendDocumentTool = defineTool({
  name: 'send_document',
  toolset: 'messages',
  title: 'Send a document',
  description:
    'Send a document such as a PDF, by the id of media uploaded to this number or by a public https link, with an optional caption and file name. Free-form media reaches a user only within 24 hours of their last message to this number.',
  input: SendDocumentInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendDocumentInput(input);
    const sent = await ctx.client.messages.sendDocument(request);
    return { structured: toSendResult(sent, request), summary: sendSummary('Document', sent) };
  },
});

/** The input of `send_audio`. */
export const SendAudioInputSchema = z
  .object({
    ...recipientFields,
    ...mediaFields,
    voice: z
      .boolean()
      .optional()
      .describe(
        'Send as a voice message. The file must be Ogg with the Opus codec. Default false.',
      ),
  })
  .superRefine(requireOneMedia)
  .superRefine(requireOneTarget);

/** The input of `messages.sendAudio` for a `send_audio` call. */
export function toSendAudioInput(input: z.output<typeof SendAudioInputSchema>) {
  return {
    ...toSendBase(input),
    ...toMediaRef(input),
    ...(input.voice === undefined ? {} : { voice: input.voice }),
  };
}

/** `send_audio`: an audio file or voice message by media id or public https link. */
export const sendAudioTool = defineTool({
  name: 'send_audio',
  toolset: 'messages',
  title: 'Send audio',
  description:
    'Send an audio file, or a voice message with voice set, by the id of media uploaded to this number or by a public https link. Audio takes no caption, and free-form media reaches a user only within 24 hours of their last message to this number.',
  input: SendAudioInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendAudioInput(input);
    const sent = await ctx.client.messages.sendAudio(request);
    const what = input.voice === true ? 'Voice message' : 'Audio';
    return { structured: toSendResult(sent, request), summary: sendSummary(what, sent) };
  },
});

/** The input of `send_sticker`. */
export const SendStickerInputSchema = z
  .object({ ...recipientFields, ...mediaFields })
  .superRefine(requireOneMedia)
  .superRefine(requireOneTarget);

/** The input of `messages.sendSticker` for a `send_sticker` call. */
export function toSendStickerInput(input: z.output<typeof SendStickerInputSchema>) {
  return { ...toSendBase(input), ...toMediaRef(input) };
}

/** `send_sticker`: a sticker by media id or public https link. */
export const sendStickerTool = defineTool({
  name: 'send_sticker',
  toolset: 'messages',
  title: 'Send a sticker',
  description:
    'Send a WebP sticker, by the id of media uploaded to this number or by a public https link. Stickers take no caption, and free-form media reaches a user only within 24 hours of their last message to this number.',
  input: SendStickerInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendStickerInput(input);
    const sent = await ctx.client.messages.sendSticker(request);
    return { structured: toSendResult(sent, request), summary: sendSummary('Sticker', sent) };
  },
});

// ---------------------------------------------------------------------------
// Interactive messages
// ---------------------------------------------------------------------------

const footerField = z
  .string()
  .min(1)
  .max(LIMITS.interactiveFooter)
  .optional()
  .describe(`Footer text, at most ${LIMITS.interactiveFooter} characters.`);

/** The input of `send_reply_buttons`. */
export const SendReplyButtonsInputSchema = z
  .object({
    ...recipientFields,
    body: z
      .string()
      .min(1)
      .max(LIMITS.interactiveBody)
      .describe(`The message text, at most ${LIMITS.interactiveBody} characters.`),
    buttons: z
      .array(
        z.object({
          id: z
            .string()
            .min(1)
            .max(LIMITS.replyButtonId)
            .describe(
              `Comes back in the reply webhook when the button is tapped; at most ${LIMITS.replyButtonId} characters, distinct across the buttons.`,
            ),
          title: z
            .string()
            .min(1)
            .max(LIMITS.replyButtonTitle)
            .describe(`The button label, at most ${LIMITS.replyButtonTitle} characters.`),
        }),
      )
      .min(1)
      .max(LIMITS.replyButtons)
      .describe(`One to ${LIMITS.replyButtons} reply buttons.`),
    header: InteractiveHeaderSchema.optional().describe(
      'Optional header: text, or an image, video or document by mediaId or link.',
    ),
    footer: footerField,
  })
  .superRefine(requireOneTarget);

/** The input of `messages.sendReplyButtons` for a `send_reply_buttons` call. */
export function toSendReplyButtonsInput(input: z.output<typeof SendReplyButtonsInputSchema>) {
  return {
    ...toSendBase(input),
    body: input.body,
    buttons: input.buttons.map((button) => ({ id: button.id, title: button.title })),
    ...(input.header === undefined ? {} : { header: toInteractiveHeader(input.header) }),
    ...(input.footer === undefined ? {} : { footer: input.footer }),
  };
}

/** `send_reply_buttons`: a message with up to three reply buttons. */
export const sendReplyButtonsTool = defineTool({
  name: 'send_reply_buttons',
  toolset: 'messages',
  title: 'Send reply buttons',
  description:
    'Send a message with one to three reply buttons, and an optional header and footer; a tap comes back as a webhook carrying the button’s id. Interactive messages reach a user only within 24 hours of their last message to this number.',
  input: SendReplyButtonsInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendReplyButtonsInput(input);
    const sent = await ctx.client.messages.sendReplyButtons(request);
    return {
      structured: toSendResult(sent, request),
      summary: sendSummary('Reply-button message', sent),
    };
  },
});

/** The input of `send_list`. */
export const SendListInputSchema = z
  .object({
    ...recipientFields,
    body: z
      .string()
      .min(1)
      .max(LIMITS.listBody)
      .describe(`The message text, at most ${LIMITS.listBody} characters.`),
    buttonText: z
      .string()
      .min(1)
      .max(LIMITS.listButtonText)
      .describe(
        `Label of the button that opens the list, at most ${LIMITS.listButtonText} characters.`,
      ),
    sections: z
      .array(
        z.object({
          title: z
            .string()
            .min(1)
            .max(LIMITS.listSectionTitle)
            .optional()
            .describe(
              `Section title, at most ${LIMITS.listSectionTitle} characters. Required when the list has more than one section.`,
            ),
          rows: z
            .array(
              z.object({
                id: z
                  .string()
                  .min(1)
                  .max(LIMITS.listRowId)
                  .describe(
                    `Comes back in the reply webhook when the row is chosen; at most ${LIMITS.listRowId} characters, distinct across the list.`,
                  ),
                title: z
                  .string()
                  .min(1)
                  .max(LIMITS.listRowTitle)
                  .describe(`Row title, at most ${LIMITS.listRowTitle} characters.`),
                description: z
                  .string()
                  .min(1)
                  .max(LIMITS.listRowDescription)
                  .optional()
                  .describe(`Row description, at most ${LIMITS.listRowDescription} characters.`),
              }),
            )
            .min(1)
            .max(LIMITS.listRows)
            .describe('The section’s rows; at least one.'),
        }),
      )
      .min(1)
      .max(LIMITS.listSections)
      .describe(
        `One to ${LIMITS.listSections} sections, with at most ${LIMITS.listRows} rows across all of them.`,
      ),
    header: z
      .string()
      .min(1)
      .max(LIMITS.interactiveHeaderText)
      .optional()
      .describe(
        `Header text, at most ${LIMITS.interactiveHeaderText} characters. A list takes a text header only.`,
      ),
    footer: footerField,
  })
  .superRefine(requireOneTarget);

/** The input of `messages.sendList` for a `send_list` call. */
export function toSendListInput(input: z.output<typeof SendListInputSchema>) {
  return {
    ...toSendBase(input),
    body: input.body,
    buttonText: input.buttonText,
    sections: input.sections.map((section) => ({
      ...(section.title === undefined ? {} : { title: section.title }),
      rows: section.rows.map((row) => ({
        id: row.id,
        title: row.title,
        ...(row.description === undefined ? {} : { description: row.description }),
      })),
    })),
    ...(input.header === undefined ? {} : { header: input.header }),
    ...(input.footer === undefined ? {} : { footer: input.footer }),
  };
}

/** `send_list`: a message that opens a list of choices in sections. */
export const sendListTool = defineTool({
  name: 'send_list',
  toolset: 'messages',
  title: 'Send a list message',
  description:
    'Send a message with a button that opens a list of choices grouped in sections; the choice comes back as a webhook carrying the row’s id. Interactive messages reach a user only within 24 hours of their last message to this number.',
  input: SendListInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendListInput(input);
    const sent = await ctx.client.messages.sendList(request);
    return {
      structured: toSendResult(sent, request),
      summary: sendSummary('List message', sent),
    };
  },
});

/** The input of `send_cta_url`. */
export const SendCtaUrlInputSchema = z
  .object({
    ...recipientFields,
    body: z
      .string()
      .min(1)
      .max(LIMITS.interactiveBody)
      .describe(`The message text, at most ${LIMITS.interactiveBody} characters.`),
    displayText: z
      .string()
      .min(1)
      .max(LIMITS.ctaUrlDisplayText)
      .describe(`The button label, at most ${LIMITS.ctaUrlDisplayText} characters.`),
    url: z.string().min(1).describe('The https URL the button opens.'),
    header: InteractiveHeaderSchema.optional().describe(
      'Optional header: text, or an image, video or document by mediaId or link.',
    ),
    footer: footerField,
  })
  .superRefine(requireOneTarget);

/** The input of `messages.sendCtaUrl` for a `send_cta_url` call. */
export function toSendCtaUrlInput(input: z.output<typeof SendCtaUrlInputSchema>) {
  return {
    ...toSendBase(input),
    body: input.body,
    displayText: input.displayText,
    url: input.url,
    ...(input.header === undefined ? {} : { header: toInteractiveHeader(input.header) }),
    ...(input.footer === undefined ? {} : { footer: input.footer }),
  };
}

/** `send_cta_url`: a message with one button that opens a URL. */
export const sendCtaUrlTool = defineTool({
  name: 'send_cta_url',
  toolset: 'messages',
  title: 'Send a link button',
  description:
    'Send a message with one call-to-action button that opens an https URL, and an optional header and footer. Interactive messages reach a user only within 24 hours of their last message to this number.',
  input: SendCtaUrlInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendCtaUrlInput(input);
    const sent = await ctx.client.messages.sendCtaUrl(request);
    return {
      structured: toSendResult(sent, request),
      summary: sendSummary('Link-button message', sent),
    };
  },
});

// ---------------------------------------------------------------------------
// Reactions, locations and contacts
// ---------------------------------------------------------------------------

/**
 * The input of `send_reaction`. A reaction names its message, so it takes no
 * `replyTo`, and a call that passes one is refused rather than ignored.
 */
export const SendReactionInputSchema = z
  .strictObject({
    to: recipientFields.to,
    recipient: recipientFields.recipient,
    callbackData: recipientFields.callbackData,
    messageId: z.string().min(1).describe('Id (wamid.…) of the message to react to.'),
    emoji: z
      .string()
      .describe('The emoji to react with. An empty string removes an earlier reaction.'),
  })
  .superRefine(requireOneTarget);

/** The input of `messages.sendReaction` for a `send_reaction` call. */
export function toSendReactionInput(input: z.output<typeof SendReactionInputSchema>) {
  return {
    ...toSendTarget(input),
    ...(input.callbackData === undefined ? {} : { callbackData: input.callbackData }),
    messageId: input.messageId,
    emoji: input.emoji,
  };
}

/** `send_reaction`: an emoji reaction to a received message. */
export const sendReactionTool = defineTool({
  name: 'send_reaction',
  toolset: 'messages',
  title: 'React to a message',
  description:
    'React to a message with an emoji; an empty emoji removes an earlier reaction. A reaction cannot quote another message, and it reaches a user only within 24 hours of their last message to this number.',
  input: SendReactionInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendReactionInput(input);
    const sent = await ctx.client.messages.sendReaction(request);
    const what = input.emoji === '' ? 'Reaction removal' : 'Reaction';
    return { structured: toSendResult(sent, request), summary: sendSummary(what, sent) };
  },
});

/** The input of `send_location`. */
export const SendLocationInputSchema = z
  .object({
    ...recipientFields,
    latitude: latitudeField,
    longitude: longitudeField,
    name: z.string().min(1).optional().describe('Name of the place.'),
    address: z.string().min(1).optional().describe('Address of the place.'),
  })
  .superRefine(requireOneTarget);

/** The input of `messages.sendLocation` for a `send_location` call. */
export function toSendLocationInput(input: z.output<typeof SendLocationInputSchema>) {
  return {
    ...toSendBase(input),
    latitude: input.latitude,
    longitude: input.longitude,
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.address === undefined ? {} : { address: input.address }),
  };
}

/** `send_location`: a map pin. */
export const sendLocationTool = defineTool({
  name: 'send_location',
  toolset: 'messages',
  title: 'Send a location',
  description:
    'Send a location pin, with an optional name and address. A location reaches a user only within 24 hours of their last message to this number.',
  input: SendLocationInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendLocationInput(input);
    const sent = await ctx.client.messages.sendLocation(request);
    return { structured: toSendResult(sent, request), summary: sendSummary('Location', sent) };
  },
});

/** The input of `send_contacts`. */
export const SendContactsInputSchema = z
  .object({
    ...recipientFields,
    contacts: ContactsMessageSchema.shape.contacts.describe(
      `One to ${LIMITS.contactsPerMessage} contact cards in Meta’s wire format. Each needs name.formatted_name; phones, emails, addresses, org, urls and birthday are sent as given.`,
    ),
  })
  .superRefine(requireOneTarget);

/** The input of `messages.sendContacts` for a `send_contacts` call. */
export function toSendContactsInput(input: z.output<typeof SendContactsInputSchema>) {
  return { ...toSendBase(input), contacts: input.contacts };
}

/** `send_contacts`: one or more contact cards. */
export const sendContactsTool = defineTool({
  name: 'send_contacts',
  toolset: 'messages',
  title: 'Send contact cards',
  description:
    'Send one or more contact cards, in Meta’s wire format. Contact cards reach a user only within 24 hours of their last message to this number.',
  input: SendContactsInputSchema,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input, ctx) => {
    const request = toSendContactsInput(input);
    const sent = await ctx.client.messages.sendContacts(request);
    const count = input.contacts.length;
    return {
      structured: toSendResult(sent, request),
      summary: sendSummary(count === 1 ? 'Contact card' : `${count} contact cards`, sent),
    };
  },
});

// ---------------------------------------------------------------------------
// mark_read
// ---------------------------------------------------------------------------

/** The input of `mark_read`. */
export const MarkReadInputSchema = z.object({
  messageId: z
    .string()
    .min(1)
    .describe(
      'Id (wamid.…) of a message you received. Earlier messages in the chat are marked read too.',
    ),
  typingIndicator: z
    .boolean()
    .optional()
    .describe(
      'Also show “typing…” to the sender until the next message is sent, or for up to 25 seconds. Default false.',
    ),
});

/** The output of `mark_read`. */
export const MarkReadOutputSchema = z.object({
  messageId: z.string().describe('The message that was marked as read.'),
  marked: z.literal(true).describe('Meta confirmed the receipt.'),
});

/** The input of `messages.markRead` for a `mark_read` call. */
export function toMarkReadInput(input: z.output<typeof MarkReadInputSchema>) {
  return {
    messageId: input.messageId,
    ...(input.typingIndicator === undefined ? {} : { typingIndicator: input.typingIndicator }),
  };
}

/** `mark_read`: mark a received message as read. */
export const markReadTool = defineTool({
  name: 'mark_read',
  toolset: 'messages',
  title: 'Mark a message as read',
  description:
    'Mark a received message as read, which shows blue ticks to the sender, optionally with a typing indicator. It names no recipient, so the allow list does not apply; it is free and safe to repeat.',
  input: MarkReadInputSchema,
  output: MarkReadOutputSchema,
  hints: 'write-idempotent',
  sends: false,
  run: async (input, ctx) => {
    await ctx.client.messages.markRead(toMarkReadInput(input));
    const typing = input.typingIndicator === true ? ', typing indicator shown' : '';
    return {
      structured: { messageId: input.messageId, marked: true as const },
      summary: `Message ${input.messageId} marked as read${typing}.`,
    };
  },
});

/** The tools of the `messages` toolset, in `TOOL_NAMES` order. */
export const messageTools = [
  sendTextTool,
  sendTemplateTool,
  sendImageTool,
  sendVideoTool,
  sendDocumentTool,
  sendAudioTool,
  sendStickerTool,
  sendReplyButtonsTool,
  sendListTool,
  sendCtaUrlTool,
  sendReactionTool,
  sendLocationTool,
  sendContactsTool,
  markReadTool,
] as const;
