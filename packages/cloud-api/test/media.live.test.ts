import { crc32, deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CloudApiClient } from '../src/index.js';
import { writeFixture } from './support/fixtures.js';
import { readLiveEnv } from './support/live-env.js';

// Runs only with `pnpm test:live` and the variables listed in ./support/live-env.ts.
// With MYNA_RECORD=1 it also writes scrubbed responses to test/fixtures/media/.
const live = readLiveEnv();

/** A 1×1 8-bit RGB PNG, built here so no real image is ever uploaded. */
function tinyPng(): Uint8Array {
  const chunk = (type: string, data: Buffer): Buffer => {
    const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0); // width
  header.writeUInt32BE(1, 4); // height
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB; compression, filter and interlace stay 0
  const scanline = Buffer.from([0, 0x2f, 0x8f, 0x5b]); // filter byte, then one pixel
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(scanline)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

describe.skipIf(!live.enabled)('live: media', () => {
  const png = tinyPng();
  /** The JSON answers Meta sent, in order, exactly as received. */
  const answers: Array<{ status: number; body: unknown }> = [];
  let wa: CloudApiClient;
  let mediaId: string | undefined;
  let deleted = false;

  beforeAll(() => {
    const recordingFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (response.headers.get('content-type')?.includes('json')) {
        answers.push({ status: response.status, body: await response.clone().json() });
      }
      return response;
    };
    wa = new CloudApiClient({
      accessToken: live.accessToken,
      phoneNumberId: live.phoneNumberId,
      fetch: recordingFetch,
    });
  });

  afterAll(async () => {
    if (mediaId !== undefined && !deleted) await wa.media.delete(mediaId).catch(() => undefined);
  });

  /** Write the latest answer as a fixture; does nothing unless recording is on. */
  function record(
    file: string,
    method: 'GET' | 'POST' | 'DELETE',
    endpoint: string,
    schema: string,
  ): void {
    const answer = answers.at(-1);
    if (!answer) throw new Error('no answer to record');
    writeFixture(
      `media/${file}`,
      {
        meta: {
          method,
          endpoint,
          graphVersion: wa.transport.apiVersion,
          schema,
          recordedOn: new Date().toISOString().slice(0, 10),
        },
        status: answer.status,
        body: answer.body,
      },
      live,
    );
  }

  function uploadedId(): string {
    if (mediaId === undefined) throw new Error('the upload did not succeed');
    return mediaId;
  }

  it('Meta accepts an upload and returns a media id', async () => {
    const uploaded = await wa.media.upload({
      file: png,
      mimeType: 'image/png',
      filename: 'dot.png',
    });
    mediaId = uploaded.id;
    expect(uploaded.id).toMatch(/^\d+$/);
    record('upload.json', 'POST', '/{phone-number-id}/media', 'UploadMediaResponseSchema');
  });

  it('Meta returns the download URL and metadata of the upload', async () => {
    const info = await wa.media.get(uploadedId());
    expect(info).toMatchObject({ id: uploadedId(), mime_type: 'image/png' });
    expect(Number(info.file_size)).toBe(png.byteLength);
    record('get.json', 'GET', '/{media-id}', 'MediaInfoSchema');
  });

  it('the downloaded bytes match the upload', async () => {
    const downloaded = await wa.media.download(uploadedId());
    expect(downloaded.bytes).toEqual(png);
    expect(downloaded.mimeType).toBe('image/png');
  });

  it('Meta deletes the upload', async () => {
    await wa.media.delete(uploadedId());
    deleted = true;
    record('delete.json', 'DELETE', '/{media-id}', 'SuccessResponseSchema');
  });
});
