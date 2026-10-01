import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CloudApiClient,
  MynaError,
  PermanentError,
  UnexpectedResponseError,
  ValidationError,
} from '../src/index.js';
import { MEDIA_TYPES } from '../src/schemas/media.js';

const MiB = 1024 * 1024;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_SHA256 = createHash('sha256').update(PNG).digest();
const DOWNLOAD_URL = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=777&hash=sig';

type Reply = () => Response | Promise<Response>;

/** A client whose fetch answers with the queued replies, in order. */
function client(...replies: Reply[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const next = replies.shift();
    if (!next) throw new Error('no reply queued');
    return next();
  });
  const wa = new CloudApiClient({
    accessToken: 't',
    phoneNumberId: '123',
    fetch,
    retry: { baseDelayMs: 0, maxDelayMs: 0 },
  });
  const call = (index: number) => {
    const [url, init] = fetch.mock.calls[index] as [string, RequestInit];
    return { url, init, headers: init.headers as Record<string, string> };
  };
  return { wa, fetch, call };
}

const json =
  (body: unknown, status = 200): Reply =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const bytes =
  (body: Uint8Array, contentType = 'image/png'): Reply =>
  () =>
    new Response(body, { status: 200, headers: { 'content-type': contentType } });

const dropped: Reply = () => {
  throw new TypeError('fetch failed');
};

function info(overrides: Record<string, unknown> = {}) {
  return {
    messaging_product: 'whatsapp',
    url: DOWNLOAD_URL,
    mime_type: 'image/png',
    sha256: PNG_SHA256.toString('hex'),
    file_size: String(PNG.byteLength),
    id: '777',
    ...overrides,
  };
}

/** A Blob of `size` bytes that shares one 1 MiB buffer, so huge sizes stay cheap. */
function blobOfSize(size: number): Blob {
  const chunk = new Blob([new Uint8Array(Math.min(size, MiB))]);
  const parts: Blob[] = Array.from({ length: Math.floor(size / MiB) }, () => chunk);
  const rest = size % MiB;
  return new Blob(rest === 0 ? parts : [...parts, new Uint8Array(rest)]);
}

const notFound = json(
  {
    error: {
      code: 100,
      error_subcode: 33,
      type: 'GraphMethodException',
      message: "Unsupported get request. Object with ID '777' does not exist",
    },
  },
  400,
);

describe('MEDIA_TYPES', () => {
  it('caps each message type at the size Meta lists', () => {
    expect(MEDIA_TYPES.image.maxBytes).toBe(5 * MiB);
    expect(MEDIA_TYPES.audio.maxBytes).toBe(16 * MiB);
    expect(MEDIA_TYPES.video.maxBytes).toBe(16 * MiB);
    expect(MEDIA_TYPES.document.maxBytes).toBe(100 * MiB);
    expect(MEDIA_TYPES.sticker.maxBytes).toBe(500 * 1024);
  });

  it('keeps WebP for stickers and lists the documented formats', () => {
    expect(MEDIA_TYPES.image.mimeTypes).toEqual(['image/jpeg', 'image/png']);
    expect(MEDIA_TYPES.sticker.mimeTypes).toEqual(['image/webp']);
    expect(MEDIA_TYPES.video.mimeTypes).toEqual(['video/3gpp', 'video/mp4']);
    expect(MEDIA_TYPES.audio.mimeTypes).toContain('audio/ogg');
    expect(MEDIA_TYPES.document.mimeTypes).toContain('application/pdf');
    expect(MEDIA_TYPES.document.mimeTypes).toHaveLength(8);
  });

  it('lists each MIME type under one message type only', () => {
    const all = Object.values(MEDIA_TYPES).flatMap((spec) => [...spec.mimeTypes]);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('media.upload', () => {
  it("posts a multipart form to the phone number's media edge and returns the id", async () => {
    const { wa, call } = client(json({ id: '555' }));
    const uploaded = await wa.media.upload({ file: PNG, mimeType: 'image/png', filename: 'a.png' });

    expect(uploaded).toEqual({ id: '555' });
    const { url, init, headers } = call(0);
    expect(url).toBe('https://graph.facebook.com/v25.0/123/media');
    expect(init.method).toBe('POST');
    // fetch writes the multipart content type with its boundary.
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain('content-type');
    const form = init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect([...form.keys()].sort()).toEqual(['file', 'messaging_product', 'type']);
    expect(form.get('messaging_product')).toBe('whatsapp');
    expect(form.get('type')).toBe('image/png');
    const file = form.get('file') as File;
    expect(file.name).toBe('a.png');
    expect(file.type).toBe('image/png');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG);
  });

  it('names the file after a File, or file.<extension> when no name is given', async () => {
    const { wa, call } = client(json({ id: '1' }), json({ id: '2' }));
    await wa.media.upload({
      file: new File([PNG], 'report.pdf'),
      mimeType: 'application/pdf',
    });
    await wa.media.upload({ file: PNG, mimeType: 'audio/mpeg' });

    const first = (call(0).init.body as FormData).get('file') as File;
    const second = (call(1).init.body as FormData).get('file') as File;
    expect([first.name, first.type]).toEqual(['report.pdf', 'application/pdf']);
    expect([second.name, second.type]).toEqual(['file.mp3', 'audio/mpeg']);
  });

  it('sends a copy of the bytes, so later changes to the buffer do not reach Meta', async () => {
    const { wa, call } = client(json({ id: '1' }));
    const buffer = new Uint8Array(PNG);
    await wa.media.upload({ file: buffer, mimeType: 'image/png' });
    buffer.fill(0);
    const file = (call(0).init.body as FormData).get('file') as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG);
  });

  it.each(
    Object.entries(MEDIA_TYPES).flatMap(([kind, spec]) =>
      spec.mimeTypes.map((mimeType) => [kind, mimeType] as const),
    ),
  )('accepts %s as %s', async (_kind, mimeType) => {
    const { wa, fetch } = client(json({ id: '1' }));
    await wa.media.upload({ file: PNG, mimeType });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(Object.entries(MEDIA_TYPES))(
    'accepts a %s file of exactly its size cap',
    async (_kind, spec) => {
      const { wa, fetch } = client(json({ id: '1' }));
      const mimeType = spec.mimeTypes[0];
      await wa.media.upload({ file: blobOfSize(spec.maxBytes), mimeType });
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each(Object.entries(MEDIA_TYPES))(
    'rejects a %s file one byte over its size cap without calling Meta',
    async (_kind, spec) => {
      const { wa, fetch } = client();
      const error = await wa.media
        .upload({ file: blobOfSize(spec.maxBytes + 1), mimeType: spec.mimeTypes[0] })
        .catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues).toEqual([
        { path: ['file'], message: expect.stringContaining(`${spec.maxBytes}-byte cap`) },
      ]);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a MIME type Meta does not accept', { file: PNG, mimeType: 'image/gif' }, ['mimeType']],
    ['a MIME type written differently', { file: PNG, mimeType: 'IMAGE/PNG' }, ['mimeType']],
    [
      'a MIME type with parameters',
      { file: PNG, mimeType: 'audio/ogg; codecs=opus' },
      ['mimeType'],
    ],
    ['an empty file', { file: new Uint8Array(0), mimeType: 'image/png' }, ['file']],
    ['a file that is not bytes', { file: 'iVBORw0KGgo=', mimeType: 'image/png' }, ['file']],
    ['an empty file name', { file: PNG, mimeType: 'image/png', filename: '' }, ['filename']],
  ])('rejects %s without calling Meta', async (_label, input, path) => {
    const { wa, fetch } = client();
    const error = await wa.media.upload(input as never).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues[0].path).toEqual(path);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retries after a dropped connection with the same form', async () => {
    const { wa, fetch, call } = client(dropped, json({ id: '555' }));
    const uploaded = await wa.media.upload({ file: PNG, mimeType: 'image/png' });
    expect(uploaded.id).toBe('555');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(call(1).init.body).toBe(call(0).init.body);
  });

  it('throws UnexpectedResponseError when the answer has no id', async () => {
    const { wa } = client(json({ success: true }));
    await expect(wa.media.upload({ file: PNG, mimeType: 'image/png' })).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    );
  });
});

describe('media.get', () => {
  it('reads the media by id, naming this phone number', async () => {
    const { wa, call } = client(json(info({ extra_field: { kept: true } })));
    const media = await wa.media.get('777');

    expect(call(0).url).toBe('https://graph.facebook.com/v25.0/777?phone_number_id=123');
    expect(call(0).init.method).toBe('GET');
    expect(call(0).init.body).toBeNull();
    expect(media).toEqual(info({ extra_field: { kept: true } }));
  });

  it('accepts the file size as a string or a number', async () => {
    const { wa } = client(json(info({ file_size: '11' })), json(info({ file_size: 11 })));
    expect((await wa.media.get('777')).file_size).toBe('11');
    expect((await wa.media.get('777')).file_size).toBe(11);
  });

  it.each([
    ['an empty id', ''],
    ['an id with letters', 'abc'],
    ['a path', '../123'],
    ['an id with a slash', '12/34'],
    ['a URL', DOWNLOAD_URL],
  ])('rejects %s without calling Meta', async (_label, id) => {
    const { wa, fetch } = client();
    const error = await wa.media.get(id).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('throws UnexpectedResponseError when the answer has no download URL', async () => {
    const { url: _url, ...withoutUrl } = info();
    const { wa } = client(json(withoutUrl));
    const error = await wa.media.get('777').catch((e) => e);
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(error.issues[0].path).toEqual(['url']);
  });

  it('maps an unknown id to PermanentError', async () => {
    const { wa } = client(notFound);
    const error = await wa.media.get('777').catch((e) => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error).toMatchObject({ code: 100, subcode: 33 });
  });

  it('retries a read after a dropped connection', async () => {
    const { wa, fetch } = client(dropped, json(info()));
    await expect(wa.media.get('777')).resolves.toMatchObject({ id: '777' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('media.download', () => {
  it('reads a fresh URL, then fetches that URL with the token and returns the bytes', async () => {
    const { wa, fetch, call } = client(json(info()), bytes(PNG));
    const downloaded = await wa.media.download('777');

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(call(0).url).toBe('https://graph.facebook.com/v25.0/777?phone_number_id=123');
    expect(call(1).url).toBe(DOWNLOAD_URL);
    expect(call(1).init.method).toBe('GET');
    expect(call(1).headers.authorization).toBe('Bearer t');
    expect(downloaded.bytes).toEqual(PNG);
    expect(downloaded.mimeType).toBe('image/png');
    expect(downloaded.info).toEqual(info());
  });

  it.each([
    ['upper-case hex', PNG_SHA256.toString('hex').toUpperCase()],
    ['base64', PNG_SHA256.toString('base64')],
    ['unpadded base64url', PNG_SHA256.toString('base64url')],
  ])('accepts a sha256 written in %s', async (_label, sha256) => {
    const { wa } = client(json(info({ sha256 })), bytes(PNG));
    await expect(wa.media.download('777')).resolves.toMatchObject({ bytes: PNG });
  });

  it('throws UnexpectedResponseError when the bytes do not match the sha256', async () => {
    const other = createHash('sha256').update('something else').digest('hex');
    const { wa } = client(json(info({ sha256: other })), bytes(PNG));
    const error = await wa.media.download('777').catch((e) => e);

    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(error.responseBody).toEqual({
      expectedSha256: other,
      receivedSha256: PNG_SHA256.toString('hex'),
      byteLength: PNG.byteLength,
    });
    expect(error.message).not.toContain('hash=sig');
  });

  it('refuses a download URL on an untrusted host before sending the token', async () => {
    const { wa, fetch } = client(json(info({ url: 'https://files.example.org/777' })));
    const error = await wa.media.download('777').catch((e) => e);
    expect(error).toBeInstanceOf(MynaError);
    expect(error.retryable).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('makes no byte request when the read fails', async () => {
    const { wa, fetch } = client(notFound);
    await expect(wa.media.download('777')).rejects.toBeInstanceOf(PermanentError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects a URL in place of an id without calling Meta', async () => {
    const { wa, fetch } = client();
    await expect(wa.media.download(DOWNLOAD_URL)).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('media.delete', () => {
  it('deletes the media by id, naming this phone number, and resolves void', async () => {
    const { wa, call } = client(json({ success: true }));
    await expect(wa.media.delete('777')).resolves.toBeUndefined();
    expect(call(0).url).toBe('https://graph.facebook.com/v25.0/777?phone_number_id=123');
    expect(call(0).init.method).toBe('DELETE');
  });

  it('throws UnexpectedResponseError when Meta does not confirm', async () => {
    const { wa } = client(json({ success: false }));
    await expect(wa.media.delete('777')).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it('rejects an id that is not numeric without calling Meta', async () => {
    const { wa, fetch } = client();
    await expect(wa.media.delete('777?x=1')).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retries a delete after a dropped connection', async () => {
    const { wa, fetch } = client(dropped, json({ success: true }));
    await expect(wa.media.delete('777')).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
