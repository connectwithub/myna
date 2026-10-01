import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prettifyError, type z } from 'zod';
import { CloudApiClient } from '../src/index.js';
import { SuccessResponseSchema } from '../src/schemas/common.js';
import { MediaInfoSchema, UploadMediaResponseSchema } from '../src/schemas/media.js';
import { type FakeGraphApi, startFakeGraphApi } from '../src/testing/index.js';
import { FIXTURES_DIR, type LoadedFixture, loadFixtures } from './support/fixtures.js';

/** The schemas a media fixture may name, by their exported names. */
const SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  UploadMediaResponseSchema,
  MediaInfoSchema,
  SuccessResponseSchema,
};

const MEDIA_FIXTURES = join(FIXTURES_DIR, 'media');

function schemaFor(fixture: LoadedFixture): z.ZodType | undefined {
  return Object.hasOwn(SCHEMAS, fixture.meta.schema) ? SCHEMAS[fixture.meta.schema] : undefined;
}

function topLevelKeys(value: unknown): string[] {
  return typeof value === 'object' && value !== null ? Object.keys(value).sort() : [];
}

// Recorded Meta responses under test/fixtures/media/. With no recordings yet both
// checks pass without checking anything.
describe('recorded media responses', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi();
    wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
    });
  });
  afterAll(() => graph.close());

  it('parse with the schema they name and keep every field', () => {
    const problems: string[] = [];
    for (const fixture of loadFixtures(MEDIA_FIXTURES)) {
      const schema = schemaFor(fixture);
      if (!schema) {
        problems.push(`${fixture.file}: no media schema is named ${fixture.meta.schema}`);
        continue;
      }
      const result = schema.safeParse(fixture.body);
      if (!result.success) {
        problems.push(`${fixture.file}: ${prettifyError(result.error)}`);
      } else if (!isDeepStrictEqual(result.data, fixture.body)) {
        problems.push(`${fixture.file}: parsing changed the body`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('have the status and top-level keys the fake answers the same call with', async () => {
    const problems: string[] = [];
    for (const fixture of loadFixtures(MEDIA_FIXTURES)) {
      graph.reset();
      const answer = await replay(fixture);
      if (!answer) {
        problems.push(
          `${fixture.file}: the fake has no ${fixture.meta.method} ${fixture.meta.endpoint}`,
        );
        continue;
      }
      if (answer.status !== fixture.status) {
        problems.push(`${fixture.file}: status ${fixture.status}, fake ${answer.status}`);
      }
      const recorded = topLevelKeys(fixture.body).join(', ');
      const faked = topLevelKeys(answer.body).join(', ');
      if (recorded !== faked) {
        problems.push(`${fixture.file}: keys [${recorded}], fake [${faked}]`);
      }
      const schema = schemaFor(fixture);
      if (schema && !schema.safeParse(answer.body).success) {
        problems.push(
          `${fixture.file}: the fake's answer does not parse with ${fixture.meta.schema}`,
        );
      }
    }
    expect(problems).toEqual([]);
  });

  /** Make the recorded call against the fake and return its raw answer. */
  async function replay(
    fixture: LoadedFixture,
  ): Promise<{ status: number; body: unknown } | undefined> {
    const version = fixture.meta.graphVersion;
    const send = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${graph.baseUrl}/${version}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${graph.accessToken}` },
      });
      return { status: response.status, body: (await response.json()) as unknown };
    };
    const uploaded = () =>
      wa.media.upload({ file: new Uint8Array([1, 2, 3]), mimeType: 'image/png' });
    const owner = `phone_number_id=${encodeURIComponent(graph.phoneNumberId)}`;

    switch (`${fixture.meta.method} ${fixture.meta.endpoint}`) {
      case 'POST /{phone-number-id}/media': {
        const form = new FormData();
        form.set('messaging_product', 'whatsapp');
        form.set('type', 'image/png');
        form.set('file', new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), 'a.png');
        return send(`/${graph.phoneNumberId}/media`, { method: 'POST', body: form });
      }
      case 'GET /{media-id}': {
        const { id } = await uploaded();
        return send(`/${id}?${owner}`);
      }
      case 'DELETE /{media-id}': {
        const { id } = await uploaded();
        return send(`/${id}?${owner}`, { method: 'DELETE' });
      }
      default:
        return undefined;
    }
  }
});
