import { describe, expect, it } from 'vitest';
import { CloudApiClient } from '../src/index.js';
import {
  BusinessProfileResponseSchema,
  DEFAULT_BUSINESS_PROFILE_FIELDS,
  DEFAULT_PHONE_NUMBER_FIELDS,
  PhoneNumberInfoSchema,
} from '../src/schemas/phone-number.js';
import { writeFixture } from './support/fixtures.js';
import { readLiveEnv } from './support/live-env.js';

// Runs only with `pnpm test:live` and the variables listed in ./support/live-env.ts.
// With MYNA_RECORD=1 it also writes scrubbed responses under test/fixtures/phone-number/.
// It only reads: the profile is never updated on a real number.
const live = readLiveEnv();

/**
 * What stands in for the profile's free text. The shared scrubber leaves these
 * fields alone, but they describe a real business, so a fixture never keeps them.
 */
const PROFILE_PLACEHOLDERS = {
  about: 'Myna test number',
  address: '1 Example Way, Sampletown',
  description: 'A business profile for tests.',
  email: 'hello@example.com',
} as const;

/** A profile entry with its free-text fields replaced by fixed placeholders. */
function scrubProfileEntry(entry: unknown): unknown {
  if (typeof entry !== 'object' || entry === null) return entry;
  const scrubbed: Record<string, unknown> = { ...entry };
  for (const [field, placeholder] of Object.entries(PROFILE_PLACEHOLDERS)) {
    if (field in scrubbed) scrubbed[field] = placeholder;
  }
  if (Array.isArray(scrubbed.websites)) {
    scrubbed.websites = scrubbed.websites.map((_, i) => `https://example.com/site-${i + 1}`);
  }
  return scrubbed;
}

describe.skipIf(!live.enabled)('live: phone number and business profile', () => {
  // Built inside each test: a skipped suite still runs this callback, and the client
  // refuses an empty phone-number id.
  const client = () =>
    new CloudApiClient({ accessToken: live.accessToken, phoneNumberId: live.phoneNumberId });
  const recordedOn = new Date().toISOString().slice(0, 10);

  it('Meta reports the phone number with the default fields', async () => {
    const wa = client();
    const info = await wa.phoneNumber.get();

    expect(info.id).toBe(live.phoneNumberId);
    expect(info.display_phone_number).toEqual(expect.any(String));
    expect(info.verified_name).toEqual(expect.any(String));
    expect(info.quality_rating).toEqual(expect.any(String));

    if (live.record) {
      // The body as Meta sent it: the schema keeps every field it does not model.
      const body = await wa.transport.request({
        method: 'GET',
        path: `/${live.phoneNumberId}`,
        query: { fields: DEFAULT_PHONE_NUMBER_FIELDS.join(',') },
        schema: PhoneNumberInfoSchema,
        idempotent: true,
      });
      writeFixture(
        'phone-number/phone-number.json',
        {
          meta: {
            method: 'GET',
            endpoint: '/{phone-number-id}',
            graphVersion: wa.transport.apiVersion,
            schema: 'PhoneNumberInfoSchema',
            recordedOn,
          },
          status: 200,
          body,
        },
        live,
      );
    }
  });

  it('Meta reports the business profile', async () => {
    const wa = client();
    const profile = await wa.businessProfile.get();
    expect(profile).toEqual(expect.any(Object));

    if (live.record) {
      const body = await wa.transport.request({
        method: 'GET',
        path: `/${live.phoneNumberId}/whatsapp_business_profile`,
        query: { fields: DEFAULT_BUSINESS_PROFILE_FIELDS.join(',') },
        schema: BusinessProfileResponseSchema,
        idempotent: true,
      });
      writeFixture(
        'phone-number/business-profile.json',
        {
          meta: {
            method: 'GET',
            endpoint: '/{phone-number-id}/whatsapp_business_profile',
            graphVersion: wa.transport.apiVersion,
            schema: 'BusinessProfileResponseSchema',
            recordedOn,
          },
          status: 200,
          body: { ...body, data: body.data.map(scrubProfileEntry) },
        },
        live,
      );
    }
  });
});
