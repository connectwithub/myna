import { LIMITS } from '@mynakit/cloud-api';
import * as z from 'zod';
import { defineTool } from '../registry.js';
import { SendResultSchema, sendSummary, toSendResult } from '../results.js';
import { recipientFields, toSendBase } from './inputs.js';

// The pattern every tool follows, shown by send_text:
// 1. an input schema whose fields all have descriptions and take their caps from LIMITS;
// 2. a mapper to the cloud-api helper's input, with an inferred return type for the type test;
// 3. the definition: hints from the tool table, `sends` for a tool that messages `to`;
// 4. a handler that calls the helper and returns the structured result and a summary
//    that names what was sent, never its content.

/** The input of `send_text`. */
export const SendTextInputSchema = z.object({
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
});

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
    const sent = await ctx.client.messages.sendText(toSendTextInput(input));
    return { structured: toSendResult(sent, input.to), summary: sendSummary('Text message', sent) };
  },
});

const pending = async (): Promise<never> => {
  throw new Error('not implemented yet');
};

const recipientOnly = z.object(recipientFields);

/** `send_template`: an approved template, the only message allowed outside the 24-hour window. */
export const sendTemplateTool = defineTool({
  name: 'send_template',
  toolset: 'messages',
  title: 'Send a template message',
  description:
    'Send an approved message template by name and language, with values for its variables. Templates are the only messages allowed outside the 24-hour window.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_image`: an image by media id or public https link. */
export const sendImageTool = defineTool({
  name: 'send_image',
  toolset: 'messages',
  title: 'Send an image',
  description:
    'Send an image, by the id of media uploaded to this number or by a public https link.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_video`: a video by media id or public https link. */
export const sendVideoTool = defineTool({
  name: 'send_video',
  toolset: 'messages',
  title: 'Send a video',
  description:
    'Send a video, by the id of media uploaded to this number or by a public https link.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_document`: a document by media id or public https link. */
export const sendDocumentTool = defineTool({
  name: 'send_document',
  toolset: 'messages',
  title: 'Send a document',
  description:
    'Send a document, by the id of media uploaded to this number or by a public https link, with an optional file name.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_audio`: an audio file or voice message by media id or public https link. */
export const sendAudioTool = defineTool({
  name: 'send_audio',
  toolset: 'messages',
  title: 'Send audio',
  description:
    'Send an audio file or a voice message, by the id of media uploaded to this number or by a public https link.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_sticker`: a sticker by media id or public https link. */
export const sendStickerTool = defineTool({
  name: 'send_sticker',
  toolset: 'messages',
  title: 'Send a sticker',
  description:
    'Send a sticker, by the id of media uploaded to this number or by a public https link.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_reply_buttons`: a message with up to three reply buttons. */
export const sendReplyButtonsTool = defineTool({
  name: 'send_reply_buttons',
  toolset: 'messages',
  title: 'Send reply buttons',
  description: 'Send a message with one to three reply buttons, and an optional header and footer.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_list`: a message that opens a list of choices in sections. */
export const sendListTool = defineTool({
  name: 'send_list',
  toolset: 'messages',
  title: 'Send a list message',
  description: 'Send a message with a button that opens a list of choices, grouped in sections.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_cta_url`: a message with one button that opens a URL. */
export const sendCtaUrlTool = defineTool({
  name: 'send_cta_url',
  toolset: 'messages',
  title: 'Send a link button',
  description: 'Send a message with one call-to-action button that opens a URL.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_reaction`: an emoji reaction to a received message. */
export const sendReactionTool = defineTool({
  name: 'send_reaction',
  toolset: 'messages',
  title: 'React to a message',
  description:
    'React to a message with an emoji; an empty emoji removes an earlier reaction. A reaction cannot quote another message.',
  input: z.object({ to: recipientFields.to, callbackData: recipientFields.callbackData }),
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_location`: a map pin. */
export const sendLocationTool = defineTool({
  name: 'send_location',
  toolset: 'messages',
  title: 'Send a location',
  description: 'Send a location pin, with an optional name and address.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `send_contacts`: one or more contact cards. */
export const sendContactsTool = defineTool({
  name: 'send_contacts',
  toolset: 'messages',
  title: 'Send contact cards',
  description: 'Send one or more contact cards, in Meta’s wire format.',
  input: recipientOnly,
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: pending,
});

/** `mark_read`: mark a received message as read. */
export const markReadTool = defineTool({
  name: 'mark_read',
  toolset: 'messages',
  title: 'Mark a message as read',
  description:
    'Mark a received message as read, which shows blue ticks to the sender, optionally with a typing indicator.',
  input: z.object({}),
  output: z.object({}),
  hints: 'write-idempotent',
  sends: false,
  run: pending,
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
