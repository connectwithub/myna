import { createHash } from 'node:crypto';
import { type FileHandle, open, readFile, stat, unlink } from 'node:fs/promises';
import { basename } from 'node:path';
import { MEDIA_TYPES } from '@mynakit/cloud-api';
import * as z from 'zod';
import { MYNA_MCP_DEFAULTS } from '../defaults.js';
import { defineTool } from '../registry.js';
import { ToolFailure } from '../results.js';
import { type RootedPath, resolveExistingPath, resolveNewFilePath } from '../safety/paths.js';

type MediaMimeType = (typeof MEDIA_TYPES)[keyof typeof MEDIA_TYPES]['mimeTypes'][number];

/** Every MIME type the Cloud API takes for an upload, from `MEDIA_TYPES`. */
export const MEDIA_MIME_TYPES = Object.values(MEDIA_TYPES).flatMap((spec) => [
  ...spec.mimeTypes,
]) as [MediaMimeType, ...MediaMimeType[]];

/** The size cap, in bytes, for a MIME type from `MEDIA_TYPES`; `undefined` for any other. */
function capFor(mimeType: string): number | undefined {
  for (const spec of Object.values(MEDIA_TYPES)) {
    if ((spec.mimeTypes as ReadonlyArray<string>).includes(mimeType)) return spec.maxBytes;
  }
  return undefined;
}

const mediaIdField = z
  .string()
  .regex(/^\d+$/, 'expected a numeric media id')
  .describe('Media id (digits), as upload_media returns it or an inbound message carries it.');

// ---------------------------------------------------------------------------
// upload_media
// ---------------------------------------------------------------------------

/** The input of `upload_media`. */
export const UploadMediaInputSchema = z
  .object({
    mimeType: z
      .enum(MEDIA_MIME_TYPES)
      .describe(
        'The file’s MIME type, one of those the Cloud API takes. It also picks the size cap: see the myna://limits resource.',
      ),
    path: z
      .string()
      .min(1)
      .optional()
      .describe(
        'A file under the server root (MYNA_MCP_ROOT), relative to it or absolute. Give exactly one of path and dataBase64.',
      ),
    dataBase64: z
      .string()
      .min(1)
      .optional()
      .describe(
        `The file’s bytes as base64, for small files: at most ${MYNA_MCP_DEFAULTS.maxInlineBytes} bytes decoded by default. Give exactly one of path and dataBase64.`,
      ),
    filename: z
      .string()
      .min(1)
      .optional()
      .describe(
        'File name sent with the upload. Defaults to the name of the file at path, else file.<extension>.',
      ),
  })
  .superRefine((value, ctx) => {
    if ((value.path === undefined) === (value.dataBase64 === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['path'],
        message: 'Give exactly one of path and dataBase64.',
      });
    }
  });

/** The output of `upload_media`. */
export const UploadMediaOutputSchema = z.object({
  mediaId: z
    .string()
    .describe(
      'The media id, for send_image, send_video, send_document, send_audio and send_sticker.',
    ),
  mimeType: z.string().describe('The MIME type the file was uploaded as.'),
  bytes: z.number().int().nonnegative().describe('The size of the uploaded file in bytes.'),
  sha256: z.string().describe('SHA-256 of the uploaded bytes, in hex.'),
});

/** The bytes of an upload, and the file name they came with. */
interface UploadSource {
  readonly bytes: Uint8Array;
  readonly filename: string | undefined;
}

/** `upload_media`: upload a file under the root, or inline base64 bytes. */
export const uploadMediaTool = defineTool({
  name: 'upload_media',
  toolset: 'media',
  title: 'Upload media',
  description:
    'Upload media to this number from a file under the server root or from base64 bytes, and get a media id to send. The id works for this number only and expires after about 30 days; uploading is free.',
  input: UploadMediaInputSchema,
  output: UploadMediaOutputSchema,
  hints: 'write',
  sends: false,
  run: async (input, ctx) => {
    const source =
      input.path === undefined
        ? decodeInline(input.dataBase64 ?? '', ctx.settings.maxInlineBytes)
        : await readUnderRoot(ctx.root, input.path, input.mimeType);
    throwIfCancelled(ctx.signal);
    const filename = input.filename ?? source.filename;
    const uploaded = await ctx.client.media.upload({
      file: source.bytes,
      mimeType: input.mimeType,
      filename,
    });
    const sha256 = createHash('sha256').update(source.bytes).digest('hex');
    return {
      structured: {
        mediaId: uploaded.id,
        mimeType: input.mimeType,
        bytes: source.bytes.byteLength,
        sha256,
      },
      summary: `Uploaded ${source.bytes.byteLength} bytes of ${input.mimeType} as media ${uploaded.id}. The id works for this number only and expires after about 30 days.`,
    };
  },
});

/**
 * Read a file for upload from under the root. Its size is checked against the
 * cap for its MIME type before a byte is read.
 */
async function readUnderRoot(root: string, path: string, mimeType: string): Promise<UploadSource> {
  const rooted = await resolveExistingPath(root, path);
  const info = await stat(rooted.absolute);
  if (!info.isFile()) throw new ToolFailure('file', `${rooted.relative} is not a regular file.`);
  const cap = capFor(mimeType);
  if (info.size === 0) throw new ToolFailure('file', `${rooted.relative} is empty.`);
  if (cap !== undefined && info.size > cap)
    throw overCap(rooted.relative, info.size, mimeType, cap);
  const bytes = await readFile(rooted.absolute);
  // The file may have grown between the size check and the read.
  if (cap !== undefined && bytes.byteLength > cap) {
    throw overCap(rooted.relative, bytes.byteLength, mimeType, cap);
  }
  return { bytes, filename: basename(rooted.absolute) };
}

function overCap(shown: string, size: number, mimeType: string, cap: number): ToolFailure {
  return new ToolFailure(
    'file',
    `${shown} is ${size} bytes, over the ${cap}-byte cap for ${mimeType}. Nothing was uploaded.`,
  );
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decode `dataBase64`, refusing more than `limit` bytes before decoding anything. */
function decodeInline(encoded: string, limit: number): UploadSource {
  const compact = encoded.replace(/\s+/g, '');
  const unpadded = compact.replace(/=+$/, '');
  if (!BASE64.test(compact) || unpadded.length % 4 === 1) {
    const message = 'dataBase64 is not valid base64.';
    throw new ToolFailure('validation', message, { issues: [{ path: ['dataBase64'], message }] });
  }
  const size = Math.floor((unpadded.length * 3) / 4);
  if (size > limit) {
    throw new ToolFailure(
      'file',
      `dataBase64 decodes to ${size} bytes, over the inline limit of ${limit} bytes. Upload a file under the server root with path instead.`,
    );
  }
  return { bytes: Buffer.from(compact, 'base64'), filename: undefined };
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ToolFailure('timeout', 'The client cancelled the call before it started.');
  }
}

// ---------------------------------------------------------------------------
// get_media
// ---------------------------------------------------------------------------

/** The input of `get_media`. */
export const GetMediaInputSchema = z.object({ mediaId: mediaIdField });

/** The output of `get_media`. Meta’s short-lived download URL is left out. */
export const GetMediaOutputSchema = z.object({
  mediaId: z.string().describe('The media id.'),
  mimeType: z.string().describe('The file’s MIME type.'),
  sha256: z.string().describe('SHA-256 of the file, as Meta reports it.'),
  fileSize: z.number().int().nonnegative().describe('The file’s size in bytes.'),
});

/** `get_media`: an uploaded media item’s type, size and hash. */
export const getMediaTool = defineTool({
  name: 'get_media',
  toolset: 'media',
  title: 'Get media details',
  description:
    'Read the MIME type, size and SHA-256 of media on this number. Meta’s short-lived download URL is left out because it works only with the access token; use download_media for the bytes.',
  input: GetMediaInputSchema,
  output: GetMediaOutputSchema,
  hints: 'read',
  sends: false,
  run: async (input, ctx) => {
    const info = await ctx.client.media.get(input.mediaId);
    const fileSize = Number(info.file_size);
    return {
      structured: {
        mediaId: info.id,
        mimeType: info.mime_type,
        sha256: info.sha256,
        fileSize,
      },
      summary: `Media ${info.id} is ${info.mime_type}, ${fileSize} bytes.`,
    };
  },
});

// ---------------------------------------------------------------------------
// download_media
// ---------------------------------------------------------------------------

/** The input of `download_media`. */
export const DownloadMediaInputSchema = z.object({
  mediaId: mediaIdField,
  saveTo: z
    .string()
    .min(1)
    .optional()
    .describe(
      'A new file to write under the server root (MYNA_MCP_ROOT), relative to it or absolute. Its directory must exist and the file must not. Needed for anything but small images and audio, which come back inline when it is left out.',
    ),
});

/** The output of `download_media`. */
export const DownloadMediaOutputSchema = z.object({
  mediaId: z.string().describe('The media id.'),
  mimeType: z.string().describe('The file’s MIME type.'),
  sha256: z.string().describe('SHA-256 of the file, as Meta reports it.'),
  fileSize: z.number().int().nonnegative().describe('The file’s size in bytes.'),
  inline: z
    .boolean()
    .describe('True when the bytes are in this result, as an image or audio content block.'),
  savedTo: z
    .string()
    .optional()
    .describe('Where the file was written, relative to the server root.'),
});

/** `download_media`: fetch media bytes, inline or into a new file under the root. */
export const downloadMediaTool = defineTool({
  name: 'download_media',
  toolset: 'media',
  title: 'Download media',
  description:
    'Download media from this number: images and audio up to the server’s inline limit (2 MiB by default) come back inline, anything else is written with saveTo to a new file under the server root. It never overwrites a file, and downloading is free.',
  input: DownloadMediaInputSchema,
  output: DownloadMediaOutputSchema,
  hints: 'write-idempotent',
  sends: false,
  run: async (input, ctx) => {
    // Checked before any request: a path that leaves the root or names an existing file ends the call here.
    const target =
      input.saveTo === undefined ? undefined : await resolveNewFilePath(ctx.root, input.saveTo);
    const info = await ctx.client.media.get(input.mediaId);
    const fileSize = Number(info.file_size);
    const mimeType = info.mime_type;
    const described = { mediaId: info.id, mimeType, sha256: info.sha256, fileSize };
    const limit = ctx.settings.maxInlineBytes;

    if (target === undefined && !fitsInline(mimeType, fileSize, limit)) {
      return {
        structured: { ...described, inline: false },
        summary: `Media ${info.id} is ${mimeType}, ${fileSize} bytes, so it is not returned inline; only images and audio up to ${limit} bytes are. Call again with saveTo to write it under the server root.`,
      };
    }

    throwIfCancelled(ctx.signal);
    const downloaded = await ctx.client.media.download(input.mediaId);
    const bytes = downloaded.bytes;

    if (target !== undefined) {
      await writeNewFile(target, bytes);
      return {
        structured: {
          ...described,
          fileSize: bytes.byteLength,
          inline: false,
          savedTo: target.relative,
        },
        summary: `Saved media ${info.id} (${mimeType}, ${bytes.byteLength} bytes) to ${target.relative}.`,
      };
    }

    // Meta's size may have been wrong; the bytes decide.
    if (!fitsInline(mimeType, bytes.byteLength, limit)) {
      return {
        structured: { ...described, fileSize: bytes.byteLength, inline: false },
        summary: `Media ${info.id} is ${mimeType}, ${bytes.byteLength} bytes, so it is not returned inline. Call again with saveTo to write it under the server root.`,
      };
    }
    const data = Buffer.from(bytes).toString('base64');
    return {
      structured: { ...described, fileSize: bytes.byteLength, inline: true },
      summary: `Media ${info.id} (${mimeType}, ${bytes.byteLength} bytes) returned inline.`,
      extraContent: [
        mimeType.startsWith('audio/')
          ? { type: 'audio', data, mimeType }
          : { type: 'image', data, mimeType },
      ],
    };
  },
});

function fitsInline(mimeType: string, size: number, limit: number): boolean {
  return (mimeType.startsWith('image/') || mimeType.startsWith('audio/')) && size <= limit;
}

/** Create `target` exclusively and write `bytes` to it; a partial file is removed. */
async function writeNewFile(target: RootedPath, bytes: Uint8Array): Promise<void> {
  let handle: FileHandle;
  try {
    handle = await open(target.absolute, 'wx');
  } catch (error) {
    const exists = errorCode(error) === 'EEXIST';
    throw new ToolFailure(
      'file',
      exists
        ? `${target.relative} already exists; nothing is overwritten.`
        : `Could not create ${target.relative} (${errorCode(error)}).`,
      { cause: error },
    );
  }
  let written = false;
  try {
    await handle.writeFile(bytes);
    written = true;
  } catch (error) {
    throw new ToolFailure('file', `Could not write ${target.relative} (${errorCode(error)}).`, {
      cause: error,
    });
  } finally {
    await handle.close();
    if (!written) await unlink(target.absolute).catch(() => undefined);
  }
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown error';
}

// ---------------------------------------------------------------------------
// delete_media
// ---------------------------------------------------------------------------

/** The input of `delete_media`. */
export const DeleteMediaInputSchema = z.object({ mediaId: mediaIdField });

/** The output of `delete_media`. */
export const DeleteMediaOutputSchema = z.object({
  mediaId: z.string().describe('The media id that was deleted.'),
  deleted: z.literal(true).describe('Meta confirmed the delete.'),
});

/** `delete_media`: delete media from this number. */
export const deleteMediaTool = defineTool({
  name: 'delete_media',
  toolset: 'media',
  title: 'Delete media',
  description:
    'Delete media from this number. Its id stops working at once and the delete cannot be undone; deleting is free.',
  input: DeleteMediaInputSchema,
  output: DeleteMediaOutputSchema,
  hints: 'destroy',
  sends: false,
  run: async (input, ctx) => {
    await ctx.client.media.delete(input.mediaId);
    return {
      structured: { mediaId: input.mediaId, deleted: true as const },
      summary: `Deleted media ${input.mediaId}.`,
    };
  },
});

/** The tools of the `media` toolset, in `TOOL_NAMES` order. */
export const mediaTools = [
  uploadMediaTool,
  getMediaTool,
  downloadMediaTool,
  deleteMediaTool,
] as const;
