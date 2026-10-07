import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { CloudApiClient } from '../src/index.js';
import {
  BusinessProfileResponseSchema,
  BusinessProfileSchema,
  DEFAULT_BUSINESS_PROFILE_FIELDS,
  DEFAULT_PHONE_NUMBER_FIELDS,
  PhoneNumberInfoSchema,
} from '../src/schemas/phone-number.js';
import { startFakeGraphApi } from '../src/testing/index.js';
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

/** Values the fake's profile is seeded with, for the fields a recorded profile holds. */
const PROFILE_SEED: Record<string, unknown> = {
  about: 'About',
  address: '1 Example Way, Sampletown',
  description: 'A description',
  email: 'hello@example.com',
  vertical: 'OTHER',
  websites: ['https://example.com'],
  profile_picture_url: 'https://example.com/picture.jpg',
};

const keysOf = (value: unknown): string[] =>
  typeof value === 'object' && value !== null ? Object.keys(value).sort() : [];

/**
 * A profile seed that makes the fake hold the fields the recorded body's profile
 * holds and no others. Meta leaves a field it has no value for out of the answer, and
 * the fake merges its seed over default values, so a field the recording lacks is
 * seeded as `undefined`, which JSON leaves out.
 */
function profileSeedFor(body: unknown): Record<string, unknown> {
  const recorded = (body as { data?: unknown[] }).data?.[0];
  const held = new Set(keysOf(recorded));
  return Object.fromEntries(
    Object.entries(PROFILE_SEED).map(([key, value]) => [key, held.has(key) ? value : undefined]),
  );
}

/** The field list each recorded read was made with, by method and endpoint. */
const DRIFT_FIELDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  'GET /{phone-number-id}': DEFAULT_PHONE_NUMBER_FIELDS,
  'GET /{phone-number-id}/whatsapp_business_profile': DEFAULT_BUSINESS_PROFILE_FIELDS,
};

/** The call a fixture was recorded from, made against a fake seeded to match it. */
async function fakeAnswer(fixture: LoadedFixture, schema: z.ZodType): Promise<unknown> {
  const { method, endpoint } = fixture.meta;
  const graph = await startFakeGraphApi({ businessProfile: profileSeedFor(fixture.body) });
  try {
    const wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: false,
    });
    const fields = DRIFT_FIELDS[`${method} ${endpoint}`];
    if (!fields) throw new Error(`No drift check for ${method} ${endpoint}`);
    return await wa.transport.request({
      method,
      path: endpoint.replace('{phone-number-id}', graph.phoneNumberId),
      query: { fields: fields.join(',') },
      schema,
      idempotent: true,
    });
  } finally {
    await graph.close();
  }
}

describe('recorded phone number responses', () => {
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
