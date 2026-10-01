import { createHash } from 'node:crypto';
import { UploadMediaFormSchema } from '../../schemas/media.js';
import {
  type FakeContext,
  type FakeRoute,
  type FakeStoredMedia,
  sendBytes,
  sendError,
  sendInvalidParameter,
  sendJson,
  sendUnsupported,
  zodDetails,
} from '../state.js';

/** Path, below the fake's base URL and without a version, of the download URLs a read hands out. */
const DOWNLOAD_PATH = '/media-download';

/**
 * `POST /{phone-number-id}/media`: check the multipart form against the same
 * table as the client, then store the bytes, MIME type and SHA-256 under a new id.
 * Meta's own upload example sends no `type` part, so the file part's content type
 * stands in for a missing one.
 */
async function upload({ state, req, res }: FakeContext): Promise<void> {
  if (!(req.body instanceof FormData)) {
    sendInvalidParameter(res, 'expected a multipart/form-data body');
    return;
  }
  const fields: Record<string, unknown> = Object.fromEntries(req.body);
  if (fields.type === undefined && fields.file instanceof Blob && fields.file.type !== '') {
    fields.type = fields.file.type;
  }
  const parsed = UploadMediaFormSchema.safeParse(fields);
  if (!parsed.success) {
    sendInvalidParameter(res, zodDetails(parsed.error));
    return;
  }

  const { file, type } = parsed.data;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = state.newObjectId('media');
  state.media.set(id, {
    id,
    phoneNumberId: req.params.phoneNumberId ?? state.phoneNumberId,
    mimeType: type,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    filename: file instanceof File && file.name !== '' ? file.name : undefined,
    uploadedAt: new Date(),
  });
  sendJson(res, 200, { id });
}

/** `GET /{media-id}`: the metadata, with a download URL on the fake itself. */
function getMedia(context: FakeContext): void {
  const media = ownedMedia(context);
  if (!media) return;
  sendJson(context.res, 200, {
    messaging_product: 'whatsapp',
    url: `${context.state.baseUrl}${DOWNLOAD_PATH}/${encodeURIComponent(media.id)}`,
    mime_type: media.mimeType,
    sha256: media.sha256,
    // The Media reference types the size as a string.
    file_size: String(media.bytes.byteLength),
    id: media.id,
  });
}

/** `DELETE /{media-id}`: forget the media, which also ends its download URL. */
function deleteMedia(context: FakeContext): void {
  const media = ownedMedia(context);
  if (!media) return;
  context.state.media.delete(media.id);
  sendJson(context.res, 200, { success: true });
}

/**
 * The download URL a read handed out: the stored bytes with the stored content
 * type. The router has already checked the Bearer token. A deleted media gives
 * 404, as an expired or unknown download URL does at Meta.
 */
function download({ state, req, res }: FakeContext): void {
  const media = state.media.get(req.params.download ?? '');
  if (!media) {
    sendError(res, 404, {
      code: 100,
      type: 'GraphMethodException',
      message: 'The media does not exist or its URL has expired',
    });
    return;
  }
  sendBytes(res, 200, media.bytes, media.mimeType);
}

/**
 * The media a `/{media-id}` route matched, if the optional `phone_number_id`
 * query names the number it was uploaded on. Otherwise the answer is sent here
 * and the result is `undefined`.
 */
function ownedMedia({ state, req, res }: FakeContext): FakeStoredMedia | undefined {
  // The router matched `:mediaId`, so the media exists; the check keeps the types honest.
  const media = state.media.get(req.params.mediaId ?? '');
  if (!media) {
    sendUnsupported(res, req.method, req.params.mediaId);
    return undefined;
  }
  const owner = req.url.searchParams.get('phone_number_id');
  if (owner !== null && owner !== media.phoneNumberId) {
    sendInvalidParameter(
      res,
      `phone_number_id: media ${media.id} was not uploaded on phone number ${owner}`,
    );
    return undefined;
  }
  return media;
}

/**
 * Media routes: upload to `/{phone-number-id}/media`, read and delete by media id,
 * and the download URL a read hands out. Uploads live in `state.media`.
 */
export const mediaRoutes: ReadonlyArray<FakeRoute> = [
  { method: 'POST', path: '/:phoneNumberId/media', handler: upload },
  { method: 'GET', path: '/:mediaId', handler: getMedia },
  { method: 'DELETE', path: '/:mediaId', handler: deleteMedia },
  { method: 'GET', path: `${DOWNLOAD_PATH}/:download`, unversioned: true, handler: download },
];
