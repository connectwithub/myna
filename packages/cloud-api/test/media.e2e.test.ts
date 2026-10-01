import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  CloudApiClient,
  PermanentError,
  UnexpectedResponseError,
  ValidationError,
} from '../src/index.js';
import type { MediaApi, UploadMediaInput } from '../src/resources/media.js';
import {
  type FakeGraphApi,
  type FakeStoredMedia,
  type RecordedRequest,
  startFakeGraphApi,
} from '../src/testing/index.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 7, 7]);
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');

/** The parts of a recorded multipart upload, with the file read back to bytes. */
async function partsOf(request: RecordedRequest | undefined) {
  const form = request?.body;
  if (!(form instanceof FormData)) throw new Error('expected a multipart request');
  const file = form.get('file');
  if (!(file instanceof File)) throw new Error('expected a file part');
  return {
    messaging_product: form.get('messaging_product'),
    type: form.get('type'),
    filename: file.name,
    contentType: file.type,
    bytes: new Uint8Array(await file.arrayBuffer()),
  };
}

// End to end over real HTTP against the fake Graph API.
describe('media end to end', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi();
  });
  afterAll(() => graph.close());
  beforeEach(() => {
    graph.reset();
    wa = clientFor(graph.phoneNumberId);
  });

  function clientFor(phoneNumberId: string): CloudApiClient {
    return new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: { baseDelayMs: 0, maxDelayMs: 5 },
    });
  }

  function stored(id: string): FakeStoredMedia {
    const media = graph.media.get(id);
    if (!media) throw new Error(`the fake holds no media ${id}`);
    return media;
  }

  function upload(input: Partial<UploadMediaInput> = {}) {
    return wa.media.upload({ file: PNG, mimeType: 'image/png', filename: 'logo.png', ...input });
  }

  function call(path: string, init: RequestInit = {}) {
    return fetch(`${graph.baseUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${graph.accessToken}`, ...init.headers },
    });
  }

  describe('upload', () => {
    it('sends the file as multipart form data and the fake stores it under the new id', async () => {
      const { id } = await upload();

      expect(graph.requests).toHaveLength(1);
      const request = graph.requests[0];
      expect(request).toMatchObject({
        method: 'POST',
        path: `/v25.0/${graph.phoneNumberId}/media`,
      });
      expect(request?.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
      expect(await partsOf(request)).toEqual({
        messaging_product: 'whatsapp',
        type: 'image/png',
        filename: 'logo.png',
        contentType: 'image/png',
        bytes: PNG,
      });
      expect(stored(id)).toMatchObject({
        id,
        phoneNumberId: graph.phoneNumberId,
        mimeType: 'image/png',
        bytes: PNG,
        sha256: PNG_SHA256,
        filename: 'logo.png',
      });
    });

    it('hands out a new id for every upload', async () => {
      const first = await upload();
      const second = await upload();
      expect(first.id).not.toBe(second.id);
      expect([...graph.media.keys()]).toEqual([first.id, second.id]);
    });

    it.each([
      ['a MIME type Meta does not accept', { mimeType: 'image/gif' }],
      ['an image over 5 MB', { file: new Uint8Array(5 * 1024 * 1024 + 1) }],
      [
        'a sticker over 500 KB',
        { file: new Uint8Array(500 * 1024 + 1), mimeType: 'image/webp', filename: 's.webp' },
      ],
      ['an empty file', { file: new Uint8Array(0) }],
    ])('rejects %s before sending anything', async (_label, input) => {
      await expect(upload(input)).rejects.toBeInstanceOf(ValidationError);
      expect(graph.requests).toEqual([]);
      expect(graph.media.size).toBe(0);
    });

    it('retries after a dropped connection, sending identical bytes both times', async () => {
      graph.failNext({ kind: 'drop-connection' });
      const { id } = await upload();

      expect(graph.requests).toHaveLength(2);
      const [first, second] = await Promise.all(graph.requests.map(partsOf));
      expect(first?.bytes).toEqual(PNG);
      expect(second).toEqual(first);
      expect([...graph.media.keys()]).toEqual([id]);
    });

    it('answers an upload to a phone number the fake does not own with 100/33', async () => {
      const error = await clientFor('999')
        .media.upload({ file: PNG, mimeType: 'image/png' })
        .catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error).toMatchObject({ code: 100, subcode: 33 });
    });
  });

  describe('get', () => {
    it('returns the metadata and a download URL for an uploaded file', async () => {
      const { id } = await upload();
      const info = await wa.media.get(id);

      expect(info).toEqual({
        messaging_product: 'whatsapp',
        url: expect.stringMatching(new RegExp(`^${graph.baseUrl}/`)),
        mime_type: 'image/png',
        sha256: PNG_SHA256,
        file_size: String(PNG.byteLength),
        id,
      });
      expect(graph.requests.at(-1)).toMatchObject({
        method: 'GET',
        path: `/v25.0/${id}`,
        query: { phone_number_id: graph.phoneNumberId },
      });
    });

    it('gives PermanentError with code 100 for an id the fake does not hold', async () => {
      const error = await wa.media.get('399999999999999').catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error).toMatchObject({ code: 100, subcode: 33 });
    });

    it('refuses media that another phone number uploaded', async () => {
      const { id } = await upload();
      const error = await clientFor('100000000000002')
        .media.get(id)
        .catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error.code).toBe(100);
      expect(error.details).toContain('phone_number_id');
    });
  });

  describe('download', () => {
    it('fetches the bytes from the URL its own read returned, with the token', async () => {
      const { id } = await upload();
      const before = graph.requests.length;
      const downloaded = await wa.media.download(id);

      expect(downloaded.bytes).toEqual(PNG);
      expect(downloaded.mimeType).toBe('image/png');
      expect(downloaded.info).toMatchObject({ id, sha256: PNG_SHA256 });

      const [read, bytes, ...rest] = graph.requests.slice(before);
      expect(rest).toEqual([]);
      expect(read).toMatchObject({ method: 'GET', path: `/v25.0/${id}` });
      expect(bytes?.method).toBe('GET');
      expect(new URL(downloaded.info.url).pathname).toBe(bytes?.path);
      expect(bytes?.headers.authorization).toBe(`Bearer ${graph.accessToken}`);
    });

    it('throws UnexpectedResponseError when the reported sha256 does not match the bytes', async () => {
      const { id } = await upload();
      stored(id).sha256 = createHash('sha256').update('something else').digest('hex');
      await expect(wa.media.download(id)).rejects.toBeInstanceOf(UnexpectedResponseError);
    });

    it('takes media ids, never URLs', async () => {
      expectTypeOf<keyof MediaApi>().toEqualTypeOf<'upload' | 'get' | 'download' | 'delete'>();
      expectTypeOf<MediaApi['upload']>().parameters.toEqualTypeOf<[UploadMediaInput]>();
      expectTypeOf<MediaApi['get']>().parameters.toEqualTypeOf<[string]>();
      expectTypeOf<MediaApi['download']>().parameters.toEqualTypeOf<[string]>();
      expectTypeOf<MediaApi['delete']>().parameters.toEqualTypeOf<[string]>();
      expectTypeOf<keyof UploadMediaInput>().toEqualTypeOf<'file' | 'mimeType' | 'filename'>();

      const { id } = await upload();
      const { url } = await wa.media.get(id);
      graph.reset();
      await expect(wa.media.download(url)).rejects.toBeInstanceOf(ValidationError);
      expect(graph.requests).toEqual([]);
    });

    it('stops serving a download URL once the media is deleted', async () => {
      const { id } = await upload();
      const { url } = await wa.media.get(id);
      expect((await call(new URL(url).pathname)).status).toBe(200);

      await wa.media.delete(id);
      const response = await call(new URL(url).pathname);
      expect(response.status).toBe(404);
    });
  });

  describe('delete', () => {
    it('sends DELETE for the media id and resolves void', async () => {
      const { id } = await upload();
      await expect(wa.media.delete(id)).resolves.toBeUndefined();

      expect(graph.requests.at(-1)).toMatchObject({
        method: 'DELETE',
        path: `/v25.0/${id}`,
        query: { phone_number_id: graph.phoneNumberId },
      });
      expect(graph.media.has(id)).toBe(false);
    });

    it('makes a later read fail with PermanentError', async () => {
      const { id } = await upload();
      await wa.media.delete(id);
      const error = await wa.media.get(id).catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error.code).toBe(100);
    });
  });

  it('never puts the token in a URL', async () => {
    const { id } = await upload();
    await wa.media.download(id);
    await wa.media.delete(id);

    expect(graph.requests).toHaveLength(4);
    for (const request of graph.requests) {
      expect(request.path).not.toContain(graph.accessToken);
      expect(Object.values(request.query).join(' ')).not.toContain(graph.accessToken);
    }
  });

  // The fake's own checks, for callers that build the form by hand.
  describe('fake upload endpoint', () => {
    interface FakeAnswer {
      id: string;
      error: { code: number; error_data: { details: string } };
    }

    function form(parts: Record<string, string | Blob>): FormData {
      const body = new FormData();
      for (const [name, value] of Object.entries(parts)) body.set(name, value);
      return body;
    }

    async function postForm(body: FormData | string) {
      const response = await call(`/v25.0/${graph.phoneNumberId}/media`, { method: 'POST', body });
      return { status: response.status, body: (await response.json()) as FakeAnswer };
    }

    it('takes the MIME type from the file part when the type part is missing', async () => {
      const file = new Blob([PNG], { type: 'image/png' });
      const answer = await postForm(form({ messaging_product: 'whatsapp', file }));
      expect(answer.status).toBe(200);
      expect(stored(answer.body.id).mimeType).toBe('image/png');
    });

    it.each([
      ['no file part', { messaging_product: 'whatsapp', type: 'image/png' }, 'file'],
      [
        'the wrong messaging product',
        { messaging_product: 'sms', type: 'image/png', file: new Blob([PNG]) },
        'messaging_product',
      ],
      [
        'a type it does not accept',
        { messaging_product: 'whatsapp', type: 'image/gif', file: new Blob([PNG]) },
        'type',
      ],
    ])('answers a form with %s with 100', async (_label, parts, field) => {
      const answer = await postForm(form(parts));
      expect(answer.status).toBe(400);
      expect(answer.body.error).toMatchObject({ code: 100 });
      expect(answer.body.error.error_data.details).toMatch(new RegExp(`^${field}: `));
      expect(graph.media.size).toBe(0);
    });

    it('answers a body that is not multipart with 100', async () => {
      const answer = await postForm(JSON.stringify({ messaging_product: 'whatsapp' }));
      expect(answer.body.error).toMatchObject({ code: 100 });
      expect(graph.media.size).toBe(0);
    });
  });
});
