import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEDIA_TYPES } from '@mynakit/cloud-api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MEDIA_MIME_TYPES } from '../src/tools/media.js';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< >>\nendobj\ntrailer\n<< >>\n%%EOF\n');
const OGG = Buffer.from('OggS\u0000\u0002 fake opus bytes');

let root: string;
let harness: Harness | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'myna-media-'));
});

afterEach(async () => {
  if (harness !== undefined) expectNoSecrets(harness.logs.lines);
  await harness?.close();
  harness = undefined;
  await rm(root, { recursive: true, force: true });
});

const live = (server: Record<string, unknown> = {}) =>
  startHarness({ live: true, fake: { accessToken: TOKEN_CANARY }, server: { root, ...server } });

async function call(h: Harness, name: string, args: Record<string, unknown>) {
  const outcome = await h.call(name, args);
  expectNoSecrets(outcome.result);
  return outcome;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function upload(h: Harness, bytes: Buffer, mimeType: string): Promise<string> {
  const outcome = await call(h, 'upload_media', { mimeType, dataBase64: bytes.toString('base64') });
  expect(outcome.isError, outcome.summary).toBe(false);
  return String(outcome.structured?.mediaId);
}

describe('upload_media', () => {
  it('uploads base64 bytes and reports the id, size and hash', async () => {
    harness = await live();
    const outcome = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      dataBase64: PNG.toString('base64'),
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    const mediaId = String(outcome.structured?.mediaId);
    expect(outcome.structured).toEqual({
      mode: 'live',
      mediaId,
      mimeType: 'image/png',
      bytes: PNG.byteLength,
      sha256: sha256(PNG),
    });
    const stored = harness.graph.media.get(mediaId);
    expect(Buffer.from(stored?.bytes ?? [])).toEqual(PNG);
    expect(stored?.mimeType).toBe('image/png');
    expect(outcome.summary).toContain(mediaId);
    expect(outcome.json).toEqual(outcome.structured);
  });

  it('uploads a file under the root, named as the file is, relative or absolute', async () => {
    harness = await live();
    await writeFile(join(root, 'logo.png'), PNG);
    const relative = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      path: 'logo.png',
    });
    const absolute = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      path: join(root, 'logo.png'),
    });
    for (const outcome of [relative, absolute]) {
      expect(outcome.isError, outcome.summary).toBe(false);
      expect(outcome.structured).toMatchObject({ bytes: PNG.byteLength, sha256: sha256(PNG) });
      const stored = harness.graph.media.get(String(outcome.structured?.mediaId));
      expect(Buffer.from(stored?.bytes ?? [])).toEqual(PNG);
      expect(stored?.filename).toBe('logo.png');
    }
  });

  it('lets filename override the name', async () => {
    harness = await live();
    await writeFile(join(root, 'logo.png'), PNG);
    const outcome = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      path: 'logo.png',
      filename: 'brand.png',
    });
    expect(harness.graph.media.get(String(outcome.structured?.mediaId))?.filename).toBe(
      'brand.png',
    );
  });

  it('offers every MIME type in MEDIA_TYPES, and no other', async () => {
    harness = await live();
    const { tools } = await harness.client.listTools();
    const schema = tools.find((tool) => tool.name === 'upload_media')?.inputSchema;
    const offered = (schema?.properties?.mimeType as { enum?: string[] } | undefined)?.enum;
    const expected = Object.values(MEDIA_TYPES).flatMap((spec) => [...spec.mimeTypes]);
    expect([...(offered ?? [])].sort()).toEqual([...expected].sort());
    expect([...MEDIA_MIME_TYPES].sort()).toEqual([...expected].sort());
  });

  it.each([
    ['a MIME type that is not listed', { mimeType: 'image/gif', dataBase64: 'AAAA' }],
    ['both path and dataBase64', { mimeType: 'image/png', path: 'a.png', dataBase64: 'AAAA' }],
    ['neither path nor dataBase64', { mimeType: 'image/png' }],
    ['no MIME type', { dataBase64: 'AAAA' }],
    ['an empty path', { mimeType: 'image/png', path: '' }],
  ])('refuses %s, with no request', async (_why, args) => {
    harness = await live();
    const outcome = await call(harness, 'upload_media', args);
    expect(outcome.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
  });

  it('names the rule when path and dataBase64 are both given or both missing', async () => {
    harness = await live();
    const outcome = await call(harness, 'upload_media', { mimeType: 'image/png' });
    expect(outcome.summary).toContain('exactly one of path and dataBase64');
  });

  it('refuses base64 that decodes past the inline limit, without a request', async () => {
    harness = await live({ maxInlineBytes: 8 });
    const over = Buffer.alloc(9, 1).toString('base64');
    const outcome = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      dataBase64: over,
    });
    expect(outcome.json).toMatchObject({ error: { kind: 'file', retryable: false } });
    expect(outcome.summary).toContain('path');
    expect(harness.graph.requests).toEqual([]);

    const exact = Buffer.alloc(8, 1).toString('base64');
    const ok = await call(harness, 'upload_media', { mimeType: 'image/png', dataBase64: exact });
    expect(ok.isError, ok.summary).toBe(false);
  });

  it('refuses text that is not base64 as a validation error with a path', async () => {
    harness = await live();
    const outcome = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      dataBase64: 'not base64 at all!',
    });
    expect(outcome.json).toMatchObject({
      error: { kind: 'validation', issues: [{ path: ['dataBase64'] }] },
    });
    expect(harness.graph.requests).toEqual([]);
  });

  it('applies the cap of the MIME type to inline bytes too', async () => {
    harness = await live();
    const tooBigForASticker = Buffer.alloc(MEDIA_TYPES.sticker.maxBytes + 1, 1);
    const outcome = await call(harness, 'upload_media', {
      mimeType: 'image/webp',
      dataBase64: tooBigForASticker.toString('base64'),
    });
    expect(outcome.json).toMatchObject({ error: { kind: 'validation' } });
    expect(harness.graph.requests).toEqual([]);
  });

  it('refuses a file over its type’s cap by its size, before reading it', async () => {
    harness = await live();
    const path = join(root, 'huge.png');
    await writeFile(path, '');
    await truncate(path, MEDIA_TYPES.image.maxBytes + 1);
    const outcome = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      path: 'huge.png',
    });
    expect(outcome.json).toMatchObject({ error: { kind: 'file', retryable: false } });
    expect(outcome.summary).toContain('over the');
    expect(harness.graph.requests).toEqual([]);
  });

  it('accepts a file of exactly its type’s cap', async () => {
    harness = await live();
    const path = join(root, 'big.mp4');
    await writeFile(path, '');
    await truncate(path, MEDIA_TYPES.video.maxBytes);
    const outcome = await call(harness, 'upload_media', { mimeType: 'video/mp4', path: 'big.mp4' });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toMatchObject({ bytes: MEDIA_TYPES.video.maxBytes });
  });

  it.each([
    ['an empty file', async () => writeFile(join(root, 'f.png'), ''), 'f.png', 'is empty'],
    ['a missing file', async () => undefined, 'missing.png', 'Nothing exists'],
    ['a directory', async () => mkdir(join(root, 'dir')), 'dir', 'not a regular file'],
  ])('refuses %s as a file error, with no request', async (_why, setup, path, text) => {
    harness = await live();
    await setup();
    const outcome = await call(harness, 'upload_media', { mimeType: 'image/png', path });
    expect(outcome.json).toMatchObject({ error: { kind: 'file' } });
    expect(outcome.summary).toContain(text);
    expect(harness.graph.requests).toEqual([]);
  });

  it('is repeated once after a dropped connection, since an upload is safe to repeat', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'drop-connection' });
    const outcome = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      dataBase64: PNG.toString('base64'),
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(harness.graph.requests).toHaveLength(2);
  });
});

describe('get_media', () => {
  it('returns the type, size and hash, and leaves out Meta’s download URL', async () => {
    harness = await live();
    const mediaId = await upload(harness, PNG, 'image/png');
    const outcome = await call(harness, 'get_media', { mediaId });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toEqual({
      mode: 'live',
      mediaId,
      mimeType: 'image/png',
      sha256: sha256(PNG),
      fileSize: PNG.byteLength,
    });
    expect(Object.keys(outcome.structured ?? {}).sort()).toEqual([
      'fileSize',
      'mediaId',
      'mimeType',
      'mode',
      'sha256',
    ]);
    const everything = JSON.stringify(outcome.result);
    expect(everything).not.toContain('media-download');
    expect(everything).not.toContain(harness.graph.baseUrl);
    expect(everything).not.toMatch(/"url"/);
  });

  it('answers an unknown id with Meta’s error 100', async () => {
    harness = await live();
    const outcome = await call(harness, 'get_media', { mediaId: '999' });
    expect(outcome.json).toMatchObject({ error: { kind: 'meta', code: 100, retryable: false } });
  });

  it('is a retryable network error when both attempts get no answer', async () => {
    harness = await live();
    const mediaId = await upload(harness, PNG, 'image/png');
    harness.graph.failNext({ kind: 'drop-connection' }, { times: 2 });
    const outcome = await call(harness, 'get_media', { mediaId });
    expect(outcome.json).toMatchObject({ error: { kind: 'network', retryable: true } });
    expect(outcome.json).not.toHaveProperty('error.deliveryUnknown');
  });
});

describe('download_media', () => {
  it('returns a small image inline, as an image block with the uploaded bytes', async () => {
    harness = await live();
    const mediaId = await upload(harness, PNG, 'image/png');
    const outcome = await call(harness, 'download_media', { mediaId });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toEqual({
      mode: 'live',
      mediaId,
      mimeType: 'image/png',
      sha256: sha256(PNG),
      fileSize: PNG.byteLength,
      inline: true,
    });
    const block = outcome.result.content[2];
    expect(block).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(Buffer.from((block as { data: string }).data, 'base64')).toEqual(PNG);
    expect(outcome.json).toEqual(outcome.structured);
    expect(outcome.summary).toContain('inline');
  });

  it('returns audio inline as an audio block', async () => {
    harness = await live();
    const mediaId = await upload(harness, OGG, 'audio/ogg');
    const outcome = await call(harness, 'download_media', { mediaId });
    const block = outcome.result.content[2];
    expect(block).toMatchObject({ type: 'audio', mimeType: 'audio/ogg' });
    expect(Buffer.from((block as { data: string }).data, 'base64')).toEqual(OGG);
  });

  it('does not inline a document, and says to use saveTo, without downloading it', async () => {
    harness = await live();
    const mediaId = await upload(harness, PDF, 'application/pdf');
    const before = harness.graph.requests.length;
    const outcome = await call(harness, 'download_media', { mediaId });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toMatchObject({ inline: false, mimeType: 'application/pdf' });
    expect(outcome.structured).not.toHaveProperty('savedTo');
    expect(outcome.result.content).toHaveLength(2);
    expect(outcome.summary).toContain('saveTo');
    const paths = harness.graph.requests.slice(before).map((request) => request.path);
    expect(paths.some((path) => path.includes('media-download'))).toBe(false);
  });

  it('does not inline an image over the inline limit', async () => {
    harness = await live({ maxInlineBytes: PNG.byteLength - 1 });
    // The upload goes by path: the inline limit would refuse these bytes as base64 too.
    await writeFile(join(root, 'pic.png'), PNG);
    const uploaded = await call(harness, 'upload_media', {
      mimeType: 'image/png',
      path: 'pic.png',
    });
    const mediaId = String(uploaded.structured?.mediaId);
    const outcome = await call(harness, 'download_media', { mediaId });
    expect(outcome.structured).toMatchObject({ inline: false });
    expect(outcome.result.content).toHaveLength(2);
    expect(outcome.summary).toContain('saveTo');
  });

  it('writes a new file under the root with saveTo and returns its relative path', async () => {
    harness = await live();
    await mkdir(join(root, 'out'));
    const mediaId = await upload(harness, PDF, 'application/pdf');
    const outcome = await call(harness, 'download_media', { mediaId, saveTo: 'out/doc.pdf' });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toMatchObject({
      inline: false,
      savedTo: 'out/doc.pdf',
      fileSize: PDF.byteLength,
      mimeType: 'application/pdf',
    });
    expect(outcome.result.content).toHaveLength(2);
    expect(await readFile(join(root, 'out', 'doc.pdf'))).toEqual(PDF);
    expect(JSON.stringify(outcome.result)).not.toContain(root);
  });

  it('writes an image to the file instead of returning it inline when saveTo is given', async () => {
    harness = await live();
    const mediaId = await upload(harness, PNG, 'image/png');
    const outcome = await call(harness, 'download_media', { mediaId, saveTo: 'pic.png' });
    expect(outcome.structured).toMatchObject({ inline: false, savedTo: 'pic.png' });
    expect(outcome.result.content).toHaveLength(2);
    expect(await readFile(join(root, 'pic.png'))).toEqual(PNG);
  });

  it('never overwrites: an existing saveTo is a file error and the file is unchanged', async () => {
    harness = await live();
    const mediaId = await upload(harness, PDF, 'application/pdf');
    await writeFile(join(root, 'taken.pdf'), 'original');
    const before = harness.graph.requests.length;
    const outcome = await call(harness, 'download_media', { mediaId, saveTo: 'taken.pdf' });
    expect(outcome.json).toMatchObject({ error: { kind: 'file', retryable: false } });
    expect(await readFile(join(root, 'taken.pdf'), 'utf8')).toBe('original');
    expect(harness.graph.requests).toHaveLength(before);
  });

  it('makes no directory: a saveTo in a missing directory is a file error', async () => {
    harness = await live();
    const mediaId = await upload(harness, PDF, 'application/pdf');
    const outcome = await call(harness, 'download_media', { mediaId, saveTo: 'nope/doc.pdf' });
    expect(outcome.json).toMatchObject({ error: { kind: 'file' } });
    await expect(stat(join(root, 'nope'))).rejects.toThrow();
  });

  it('refuses a saveTo outside the root before any request', async () => {
    harness = await live();
    const mediaId = await upload(harness, PDF, 'application/pdf');
    const before = harness.graph.requests.length;
    const outcome = await call(harness, 'download_media', { mediaId, saveTo: '../escape.pdf' });
    expect(outcome.json).toMatchObject({ error: { kind: 'path_not_allowed' } });
    expect(harness.graph.requests).toHaveLength(before);
  });

  it('reports a download whose bytes do not match the hash as an error, writing nothing', async () => {
    harness = await live();
    const mediaId = await upload(harness, PDF, 'application/pdf');
    const stored = harness.graph.media.get(mediaId);
    if (stored !== undefined) stored.bytes = Buffer.from('corrupted');
    const outcome = await call(harness, 'download_media', { mediaId, saveTo: 'bad.pdf' });
    expect(outcome.isError).toBe(true);
    await expect(stat(join(root, 'bad.pdf'))).rejects.toThrow();
  });
});

describe('delete_media', () => {
  it('removes the media from the far side, after which get_media gives Meta’s error 100', async () => {
    harness = await live();
    const mediaId = await upload(harness, PNG, 'image/png');
    const outcome = await call(harness, 'delete_media', { mediaId });
    expect(outcome.structured).toEqual({ mode: 'live', mediaId, deleted: true });
    expect(harness.graph.media.has(mediaId)).toBe(false);
    const after = await call(harness, 'get_media', { mediaId });
    expect(after.json).toMatchObject({ error: { kind: 'meta', code: 100 } });
  });

  it('answers an unknown id with a meta error', async () => {
    harness = await live();
    const outcome = await call(harness, 'delete_media', { mediaId: '999' });
    expect(outcome.json).toMatchObject({ error: { kind: 'meta', code: 100 } });
  });
});

describe('the media tools’ input', () => {
  it.each(['get_media', 'download_media', 'delete_media'])(
    '%s refuses an id that is not digits, with no request',
    async (tool) => {
      harness = await live();
      for (const mediaId of ['abc', '', '../../etc', '12 34']) {
        const outcome = await call(harness, tool, { mediaId });
        expect(outcome.isError, `${tool} ${mediaId}`).toBe(true);
      }
      expect(harness.graph.requests).toEqual([]);
    },
  );
});

describe('Meta’s refusal', () => {
  it.each([
    ['upload_media', { mimeType: 'image/png', dataBase64: PNG.toString('base64') }],
    ['get_media', { mediaId: '300000000000001' }],
    ['download_media', { mediaId: '300000000000001' }],
    ['delete_media', { mediaId: '300000000000001' }],
  ])('%s reports a meta error', async (tool, args) => {
    harness = await live();
    harness.graph.failNext({ kind: 'meta-error', status: 401, code: 190 });
    const outcome = await call(harness, tool, args);
    expect(outcome.json).toMatchObject({
      error: { kind: 'meta', code: 190, category: 'auth', retryable: false, tool, mode: 'live' },
    });
    expect(outcome.json).not.toHaveProperty('error.deliveryUnknown');
    expect(harness.graph.requests).toHaveLength(1);
  });
});

describe('hints', () => {
  it('sets all four hints from the tool table', async () => {
    harness = await live();
    const { tools } = await harness.client.listTools();
    const hintsOf = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
    expect(hintsOf('upload_media')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(hintsOf('get_media')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(hintsOf('download_media')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(hintsOf('delete_media')).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
  });
});

describe('in a dry run', () => {
  it('uploads, reads, downloads and deletes against the fake, marked as a dry run', async () => {
    harness = await startHarness({ server: { root } });
    const up = await harness.call('upload_media', {
      mimeType: 'image/png',
      dataBase64: PNG.toString('base64'),
    });
    expect(up.structured).toMatchObject({ mode: 'dry_run' });
    expect(up.summary.startsWith('[dry run] ')).toBe(true);
    const mediaId = String(up.structured?.mediaId);
    const got = await harness.call('get_media', { mediaId });
    expect(got.structured).toMatchObject({ mode: 'dry_run', mediaId, fileSize: PNG.byteLength });
    const down = await harness.call('download_media', { mediaId });
    expect(down.structured).toMatchObject({ mode: 'dry_run', inline: true });
    const del = await harness.call('delete_media', { mediaId });
    expect(del.structured).toMatchObject({ mode: 'dry_run', deleted: true });
    expect(harness.graph.media.size).toBe(0);
  });
});
