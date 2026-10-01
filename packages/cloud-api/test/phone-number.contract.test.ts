import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { CloudApiClient } from '../src/index.js';
import {
  BusinessProfileResponseSchema,
  BusinessProfileSchema,
  DEFAULT_BUSINESS_PROFILE_FIELDS,
  DEFAULT_PHONE_NUMBER_FIELDS,
  PhoneNumberInfoSchema,
  type UpdateBusinessProfileInput,
} from '../src/schemas/phone-number.js';
import { type FakeGraphApi, startFakeGraphApi } from '../src/testing/index.js';
import { FIXTURES_DIR, type LoadedFixture, loadFixtures } from './support/fixtures.js';

// Responses recorded from a real number (see phone-number.live.test.ts) must parse
// with the schemas, survive a round trip with every field Meta sent, and have the
// shape the fake answers with. With no fixtures yet, only the loading check runs.
const fixtures: LoadedFixture[] = loadFixtures(join(FIXTURES_DIR, 'phone-number'));

const SCHEMAS: Record<string, z.ZodType> = {
  PhoneNumberInfoSchema,
  BusinessProfileSchema,
  BusinessProfileResponseSchema,
};

/** Values the fake is given so that its profile holds the same fields as a recorded one. */
const PROFILE_SEED: Record<string, unknown> = {
  about: 'About',
  address: '1 Example Way, Sampletown',
  description: 'A description',
  email: 'hello@example.com',
  vertical: 'OTHER',
  websites: ['https://example.com'],
  // Read-only on Meta. The fake keeps any field it is given, so it can answer with one.
  profile_picture_url: 'https://example.com/picture.jpg',
};

const keysOf = (value: unknown): string[] =>
  typeof value === 'object' && value !== null ? Object.keys(value).sort() : [];

describe('recorded phone number responses', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi();
  });
  afterAll(() => graph.close());
  beforeEach(() => {
    graph.reset();
    wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: false,
    });
  });

  /** The call a fixture was recorded from, made against the fake, with the schema's output. */
  async function fakeAnswer(fixture: LoadedFixture, schema: z.ZodType): Promise<unknown> {
    const { method, endpoint } = fixture.meta;
    if (method === 'GET' && endpoint === '/{phone-number-id}') {
      return wa.transport.request({
        method,
        path: `/${graph.phoneNumberId}`,
        query: { fields: DEFAULT_PHONE_NUMBER_FIELDS.join(',') },
        schema,
        idempotent: true,
      });
    }
    if (method === 'GET' && endpoint === '/{phone-number-id}/whatsapp_business_profile') {
      const recorded = (fixture.body as { data?: unknown[] }).data?.[0];
      const seed = Object.fromEntries(
        keysOf(recorded)
          .filter((key) => key in PROFILE_SEED)
          .map((key) => [key, PROFILE_SEED[key]]),
      );
      await wa.businessProfile.update(seed as UpdateBusinessProfileInput);
      return wa.transport.request({
        method,
        path: `/${graph.phoneNumberId}/whatsapp_business_profile`,
        query: { fields: DEFAULT_BUSINESS_PROFILE_FIELDS.join(',') },
        schema,
        idempotent: true,
      });
    }
    throw new Error(`No drift check for ${method} ${endpoint}`);
  }

  it('loads every fixture under test/fixtures/phone-number', () => {
    for (const fixture of fixtures) {
      expect(fixture.file).toMatch(/\.json$/);
      expect(SCHEMAS).toHaveProperty([fixture.meta.schema]);
    }
  });

  describe.each(fixtures.map((fixture) => [fixture.file, fixture] as const))(
    '%s',
    (_file, fixture) => {
      const schema = SCHEMAS[fixture.meta.schema];

      it('parses with the schema it names', () => {
        expect(schema).toBeDefined();
        expect(schema?.safeParse(fixture.body).success).toBe(true);
      });

      it('comes back from the schema unchanged, unknown fields included', () => {
        expect(schema?.parse(fixture.body)).toEqual(fixture.body);
      });

      it('has the top-level keys the fake answers with', async () => {
        if (!schema) throw new Error(`Unknown schema ${fixture.meta.schema}`);
        const answer = await fakeAnswer(fixture, schema);

        expect(schema.safeParse(answer).success).toBe(true);
        expect(keysOf(answer)).toEqual(keysOf(fixture.body));
        if (fixture.meta.schema === 'BusinessProfileResponseSchema') {
          const [recorded] = (fixture.body as { data: unknown[] }).data;
          const [fake] = (answer as { data: unknown[] }).data;
          expect(keysOf(fake)).toEqual(keysOf(recorded));
        }
      });
    },
  );
});
