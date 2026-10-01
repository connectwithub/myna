import { type InteractiveHeaderInput, LIMITS, type MediaRef } from '@mynakit/cloud-api';
import * as z from 'zod';
import { ToolFailure } from '../results.js';

/**
 * The recipient fields every send tool takes: `to`, `replyTo` and `callbackData`.
 * Spread them into a tool's input schema; `send_reaction` leaves out `replyTo`.
 */
export const recipientFields = {
  to: z
    .string()
    .min(1)
    .describe(
      'Recipient phone number in international format: digits with an optional leading +, e.g. 15551234567. When the server has an allow list, the number must be on it.',
    ),
  replyTo: z
    .string()
    .min(1)
    .optional()
    .describe('Id (wamid.…) of a message you received, to quote it: the reply shows above it.'),
  callbackData: z
    .string()
    .max(LIMITS.callbackData)
    .optional()
    .describe(
      `Your own string, echoed back in this message's status webhooks; at most ${LIMITS.callbackData} characters.`,
    ),
} as const;

/** The recipient fields as a tool receives them, after the schema's checks. */
export interface RecipientInput {
  /** The recipient. */
  readonly to: string;
  /** The message to quote. */
  readonly replyTo?: string | undefined;
  /** Echoed in status webhooks. */
  readonly callbackData?: string | undefined;
}

/**
 * The recipient fields as cloud-api's `SendInputBase`, leaving out what was not
 * given. The return type is inferred, not declared, so a mapper's type test can
 * see every key it produces.
 */
export function toSendBase(input: RecipientInput) {
  return {
    to: input.to,
    ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
    ...(input.callbackData === undefined ? {} : { callbackData: input.callbackData }),
  };
}

/**
 * The fields that name media for a message: `mediaId` or `link`, exactly one.
 * Spread them into an object schema and add {@link requireOneMedia} to it. They
 * are optional in the JSON Schema, which cannot say "exactly one"; the field
 * descriptions do.
 */
export const mediaFields = {
  mediaId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Id of media uploaded to this number (see upload_media). Give exactly one of mediaId and link.',
    ),
  link: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Public https URL that Meta downloads the media from when it sends the message. Give exactly one of mediaId and link.',
    ),
} as const;

/** The media fields as a tool receives them. */
export interface MediaInput {
  /** Id of media uploaded to this number. */
  readonly mediaId?: string | undefined;
  /** Public https URL. */
  readonly link?: string | undefined;
}

/**
 * A refinement for an object schema that spreads {@link mediaFields}: exactly
 * one of `mediaId` and `link`.
 */
export function requireOneMedia(value: MediaInput, ctx: z.core.$RefinementCtx<MediaInput>): void {
  if ((value.mediaId === undefined) === (value.link === undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: ['mediaId'],
      message: 'Give exactly one of mediaId and link.',
    });
  }
}

/**
 * The media fields as cloud-api's {@link MediaRef}: `{ id }` or `{ link }`.
 *
 * @param path Where the media sits in the tool input, for the issue of a bad call.
 * @throws {ToolFailure} `validation` unless exactly one of `mediaId` and `link` is given.
 */
export function toMediaRef(input: MediaInput, path: ReadonlyArray<string | number> = []): MediaRef {
  if (input.mediaId !== undefined && input.link === undefined) return { id: input.mediaId };
  if (input.link !== undefined && input.mediaId === undefined) return { link: input.link };
  const message = 'Give exactly one of mediaId and link.';
  throw new ToolFailure('validation', message, {
    issues: [{ path: [...path, 'mediaId'], message }],
  });
}

/**
 * The header of a reply-buttons or link-button message: text, or an image,
 * video or document by `mediaId` or `link`.
 */
export const InteractiveHeaderSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text').describe('A text header.'),
    text: z
      .string()
      .min(1)
      .max(LIMITS.interactiveHeaderText)
      .describe(`Header text, at most ${LIMITS.interactiveHeaderText} characters.`),
  }),
  z
    .object({
      type: z.enum(['image', 'video', 'document']).describe('A media header.'),
      ...mediaFields,
    })
    .superRefine(requireOneMedia),
]);

/** The header of a reply-buttons or link-button message as a tool receives it. */
export type InteractiveHeaderToolInput = z.output<typeof InteractiveHeaderSchema>;

/** A tool's header as cloud-api's {@link InteractiveHeaderInput}. */
export function toInteractiveHeader(header: InteractiveHeaderToolInput): InteractiveHeaderInput {
  if (header.type === 'text') return { type: 'text', text: header.text };
  return { type: header.type, ...toMediaRef(header, ['header']) };
}

/**
 * Longest distance from the equator and from the prime meridian, in degrees.
 * These bound coordinates; they are not Meta caps.
 */
export const COORDINATE_BOUNDS = { latitude: 90, longitude: 180 } as const;

/** A latitude in decimal degrees. */
export const latitudeField = z
  .number()
  .min(-COORDINATE_BOUNDS.latitude)
  .max(COORDINATE_BOUNDS.latitude)
  .describe('Latitude in decimal degrees, -90 to 90.');

/** A longitude in decimal degrees. */
export const longitudeField = z
  .number()
  .min(-COORDINATE_BOUNDS.longitude)
  .max(COORDINATE_BOUNDS.longitude)
  .describe('Longitude in decimal degrees, -180 to 180.');
