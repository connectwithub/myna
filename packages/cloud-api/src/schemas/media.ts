/**
 * Media schemas and limits. They follow Meta's WhatsApp Cloud API references
 * "Media" (upload, get URL, delete, download) and its "Supported media types"
 * section, at Graph API v25.0.
 */
import { z } from 'zod';

const KB = 1024;
const MB = 1024 * KB;

/**
 * The files the Cloud API accepts, by message type: the allowed MIME types and
 * the largest file in bytes. An upload is checked against this table before
 * anything is sent; a file Meta cannot use otherwise fails later, with error
 * 131053, when a message refers to it.
 *
 * Meta states sizes in KB and MB. Myna reads them as binary units (1 MB =
 * 1 048 576 bytes), so it never refuses a file that Meta would take.
 *
 * - `audio/ogg` means Ogg with the Opus codec, mono only.
 * - `video/*` must be H.264 video with AAC audio (one audio stream or none).
 * - `image/*` must be 8-bit RGB or RGBA.
 * - `image/webp` is for stickers only. Meta caps a static sticker at 100 KB and
 *   an animated one at 500 KB; Myna does not look inside the file, so it checks
 *   the larger cap.
 */
export const MEDIA_TYPES = {
  /** Audio and voice messages. */
  audio: {
    /** Accepted MIME types. */
    mimeTypes: ['audio/aac', 'audio/amr', 'audio/mpeg', 'audio/mp4', 'audio/ogg'],
    /** 16 MB. */
    maxBytes: 16 * MB,
  },
  /** Document messages. */
  document: {
    /** Accepted MIME types. */
    mimeTypes: [
      'text/plain',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/pdf',
    ],
    /** 100 MB. */
    maxBytes: 100 * MB,
  },
  /** Image messages. */
  image: {
    /** Accepted MIME types. */
    mimeTypes: ['image/jpeg', 'image/png'],
    /** 5 MB. */
    maxBytes: 5 * MB,
  },
  /** Sticker messages. */
  sticker: {
    /** Accepted MIME types. */
    mimeTypes: ['image/webp'],
    /** 500 KB, the cap for an animated sticker. */
    maxBytes: 500 * KB,
  },
  /** Video messages. */
  video: {
    /** Accepted MIME types. */
    mimeTypes: ['video/3gpp', 'video/mp4'],
    /** 16 MB. */
    maxBytes: 16 * MB,
  },
} as const satisfies Record<string, { mimeTypes: ReadonlyArray<string>; maxBytes: number }>;

type MediaKind = keyof typeof MEDIA_TYPES;
type MediaMimeType = (typeof MEDIA_TYPES)[MediaKind]['mimeTypes'][number];

/** File name extension per MIME type, from the same table. Used when an upload names no file. */
const EXTENSIONS: Readonly<Record<MediaMimeType, string>> = {
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'text/plain': 'txt',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/pdf': 'pdf',
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/3gpp': '3gp',
  'video/mp4': 'mp4',
};

/** The message type a MIME type belongs to, or `undefined` when the Cloud API does not take it. */
export function mediaKindOf(mimeType: string): MediaKind | undefined {
  for (const [kind, spec] of Object.entries(MEDIA_TYPES) as Array<
    [MediaKind, (typeof MEDIA_TYPES)[MediaKind]]
  >) {
    if ((spec.mimeTypes as ReadonlyArray<string>).includes(mimeType)) return kind;
  }
  return undefined;
}

/** A file name for an upload that names none: `file.<extension>`, the extension from the MIME type. */
export function defaultMediaFilename(mimeType: string): string {
  const extension = (EXTENSIONS as Readonly<Record<string, string>>)[mimeType];
  return extension === undefined ? 'file' : `file.${extension}`;
}

/** A MIME type listed in {@link MEDIA_TYPES}, exactly as written there. */
const MediaMimeTypeSchema = z.string().refine((value) => mediaKindOf(value) !== undefined, {
  error: (issue) =>
    `${String(issue.input)} is not a media type the Cloud API accepts; see MEDIA_TYPES`,
});

/** Problem with a file's size for its MIME type, or `undefined` when it fits. */
function sizeProblem(mimeType: string, size: number): string | undefined {
  if (size === 0) return 'the file is empty';
  const kind = mediaKindOf(mimeType);
  if (kind === undefined) return undefined; // reported against the MIME type instead
  const { maxBytes } = MEDIA_TYPES[kind];
  return size > maxBytes
    ? `${size} bytes is over the ${maxBytes}-byte cap for ${kind} (${mimeType})`
    : undefined;
}

/**
 * A Graph object id: digits only. Checked before an id is put in a request
 * path, so a value such as a URL or `..` never reaches the network.
 */
export const MediaIdSchema = z.string().regex(/^\d+$/, 'expected a numeric media id');

/**
 * The input of `MediaApi.upload`: the file as bytes or a `Blob`, its MIME type
 * from {@link MEDIA_TYPES}, and an optional file name. The size is checked
 * against the cap for the MIME type.
 */
export const UploadMediaInputSchema = z
  .looseObject({
    file: z.union([z.instanceof(Uint8Array), z.instanceof(Blob)], {
      error: 'expected the file as a Uint8Array or a Blob',
    }),
    mimeType: MediaMimeTypeSchema,
    filename: z.string().min(1).optional(),
  })
  .superRefine((input, ctx) => {
    const size = input.file instanceof Blob ? input.file.size : input.file.byteLength;
    const problem = sizeProblem(input.mimeType, size);
    if (problem !== undefined) ctx.addIssue({ code: 'custom', path: ['file'], message: problem });
  });

/**
 * The parts of the multipart form `POST /{phone-number-id}/media` takes:
 * `messaging_product`, `type` (the MIME type) and `file`. The fake Graph API
 * checks uploads with it, against the same table as the client.
 */
export const UploadMediaFormSchema = z
  .looseObject({
    messaging_product: z.literal('whatsapp'),
    type: MediaMimeTypeSchema,
    file: z.instanceof(Blob, { error: 'expected a file part' }),
  })
  .superRefine((form, ctx) => {
    const problem = sizeProblem(form.type, form.file.size);
    if (problem !== undefined) ctx.addIssue({ code: 'custom', path: ['file'], message: problem });
  });

/** Body of a successful `POST /{phone-number-id}/media`. */
export const UploadMediaResponseSchema = z.looseObject({
  /** The new media id. Use it in messages sent from the same phone number. */
  id: z.string().min(1),
});

/**
 * Body of a successful `GET /{media-id}`: where to download the file, and what
 * to expect. The `url` works for about 5 minutes and only with the access token.
 */
export const MediaInfoSchema = z.looseObject({
  /** Always `whatsapp`. */
  messaging_product: z.literal('whatsapp'),
  /** Download URL, valid for about 5 minutes. Fetch it with the access token. */
  url: z.url(),
  /** The file's MIME type. */
  mime_type: z.string().min(1),
  /** SHA-256 of the file. */
  sha256: z.string().min(1),
  /**
   * Size in bytes. The reference types it as a string; a number is accepted too,
   * so either encoding parses.
   */
  file_size: z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]),
  /** The media id. */
  id: z.string().min(1),
});

/**
 * What `GET /{media-id}` returns, unknown fields included.
 *
 * @useDeclaredType
 */
export type MediaInfo = z.output<typeof MediaInfoSchema>;
