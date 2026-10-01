import { createHash } from 'node:crypto';
import { UnexpectedResponseError } from '../errors/errors.js';
import { SuccessResponseSchema } from '../schemas/common.js';
import {
  defaultMediaFilename,
  MediaIdSchema,
  type MediaInfo,
  MediaInfoSchema,
  UploadMediaInputSchema,
  UploadMediaResponseSchema,
} from '../schemas/media.js';
import type { GraphTransport } from '../transport/transport.js';
import { parseOrThrow } from './shared.js';

/** A file to upload with {@link MediaApi.upload}. */
export interface UploadMediaInput {
  /** The file's bytes. A `Blob` (or `File`) is read when the request is sent. */
  file: Uint8Array | Blob;
  /**
   * The file's MIME type, one of those listed in `MEDIA_TYPES`, written exactly
   * as there (e.g. `"image/png"`). It also picks the size cap the file must fit.
   */
  mimeType: string;
  /**
   * File name sent with the upload. Defaults to the name of a `File`, else to
   * `file.<extension>` with the extension for `mimeType`.
   */
  filename?: string | undefined;
}

/** What a successful upload returns. */
export interface UploadedMedia {
  /**
   * The media id, for media messages and template headers. It works only for
   * the phone number that uploaded it and expires after about 30 days.
   */
  id: string;
}

/** A downloaded file with the metadata it was checked against. */
export interface DownloadedMedia {
  /** The file's bytes, already checked against `info.sha256`. */
  bytes: Uint8Array;
  /** The MIME type Meta reports for the file (`info.mime_type`). */
  mimeType: string;
  /** The metadata the download was made from. Its `url` stops working about 5 minutes after the call. */
  info: MediaInfo;
}

/**
 * Media for one phone number: upload a file to use in messages, read its
 * download URL and metadata, download its bytes, and delete it.
 *
 * A media id belongs to the phone number that uploaded it, and only that number
 * can send, read or delete it. An uploaded media id expires after about 30 days,
 * or earlier if deleted. A download URL from {@link MediaApi.get} lives about 5
 * minutes and needs the access token, so {@link MediaApi.download} takes the
 * media id rather than a URL and fetches a fresh one each time.
 *
 * ```ts
 * const { id } = await wa.media.upload({ file: bytes, mimeType: 'image/png' });
 * const { bytes: copy } = await wa.media.download(id);
 * await wa.media.delete(id);
 * ```
 */
export class MediaApi {
  readonly #transport: GraphTransport;
  readonly #phoneNumberId: string;

  constructor(transport: GraphTransport, phoneNumberId: string) {
    this.#transport = transport;
    this.#phoneNumberId = phoneNumberId;
  }

  /**
   * Upload a file to this phone number as a multipart form to
   * `/{phone-number-id}/media`. The MIME type must be in `MEDIA_TYPES` and the
   * file must fit the size cap for its type; both are checked before anything is
   * sent, and a failure throws `ValidationError`.
   *
   * Retried on network failure: the worst case of a repeat is an unused media
   * id, which expires on its own.
   *
   * @returns the new media id, valid for about 30 days on this phone number only.
   */
  async upload(input: UploadMediaInput): Promise<UploadedMedia> {
    const { file, mimeType, filename } = parseOrThrow(
      UploadMediaInputSchema,
      input,
      'Invalid media upload',
    );
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('type', mimeType);
    // A new Blob with the declared type, so the file part's content type matches
    // `type`. It holds its own copy of the bytes, so a retry sends exactly what the
    // first attempt sent even if the caller reuses its buffer.
    form.set(
      'file',
      new Blob([file], { type: mimeType }),
      filename ?? fallbackFilename(file, mimeType),
    );
    const response = await this.#transport.request({
      method: 'POST',
      path: `/${encodeURIComponent(this.#phoneNumberId)}/media`,
      body: form,
      schema: UploadMediaResponseSchema,
      idempotent: true,
    });
    return { id: response.id };
  }

  /**
   * Read a media file's metadata and a download URL with `GET /{media-id}`.
   * The URL lives about 5 minutes and must be fetched with the access token;
   * {@link MediaApi.download} does both.
   *
   * The request names this phone number (`phone_number_id`), and Meta answers
   * only when the media belongs to it.
   */
  async get(mediaId: string): Promise<MediaInfo> {
    const id = parseOrThrow(MediaIdSchema, mediaId, 'Invalid media id');
    return this.#transport.request({
      method: 'GET',
      path: `/${encodeURIComponent(id)}`,
      query: { phone_number_id: this.#phoneNumberId },
      schema: MediaInfoSchema,
      idempotent: true,
    });
  }

  /**
   * Download a media file's bytes: {@link MediaApi.get} for a fresh URL, then an
   * authenticated GET of that URL, and only that URL. The bytes must match the
   * SHA-256 that `get` reported, or the call throws `UnexpectedResponseError`.
   *
   * The access token is sent only to the host of the configured `baseUrl` or a
   * trusted Meta host; a URL elsewhere is refused before any request.
   */
  async download(mediaId: string): Promise<DownloadedMedia> {
    const info = await this.get(mediaId);
    const { bytes } = await this.#transport.getBytes(info.url);
    const digest = createHash('sha256').update(bytes).digest();
    if (!sameDigest(info.sha256, digest)) {
      throw new UnexpectedResponseError(
        `Downloaded media ${info.id} does not match the sha256 Meta reported for it`,
        {
          httpStatus: 200,
          responseBody: {
            expectedSha256: info.sha256,
            receivedSha256: digest.toString('hex'),
            byteLength: bytes.byteLength,
          },
        },
      );
    }
    return { bytes, mimeType: info.mime_type, info };
  }

  /**
   * Delete a media file with `DELETE /{media-id}`, before its 30 days are up.
   * Like {@link MediaApi.get}, the request names this phone number. Resolves
   * when Meta confirms with `{ success: true }`.
   */
  async delete(mediaId: string): Promise<void> {
    const id = parseOrThrow(MediaIdSchema, mediaId, 'Invalid media id');
    const response = await this.#transport.request({
      method: 'DELETE',
      path: `/${encodeURIComponent(id)}`,
      query: { phone_number_id: this.#phoneNumberId },
      schema: SuccessResponseSchema,
      idempotent: true,
    });
    if (!response.success) {
      throw new UnexpectedResponseError(`Meta did not confirm the delete of media ${id}`, {
        httpStatus: 200,
        responseBody: response,
      });
    }
  }
}

/** The name of a `File`, else `file.<extension>` for the MIME type. */
function fallbackFilename(file: Uint8Array | Blob, mimeType: string): string {
  return file instanceof File && file.name !== '' ? file.name : defaultMediaFilename(mimeType);
}

/**
 * Whether a reported SHA-256 names this digest. Meta does not say how the hash
 * is encoded, so hex (either case) and base64 (standard or URL-safe, padded or
 * not) are all accepted.
 */
function sameDigest(reported: string, digest: Buffer): boolean {
  const value = reported.trim();
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase() === digest.toString('hex');
  const base64url = value.replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_');
  return base64url === digest.toString('base64url');
}
