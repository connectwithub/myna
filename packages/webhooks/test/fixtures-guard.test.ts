import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebhookPayloadSchema } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { FIXTURES_DIR, findSecrets, listFixtureFiles, liveVariables } from './support/fixtures.js';
import { isPlaceholder, scrub } from './support/scrub.js';

// Recorded webhooks are committed, so none may hold a live credential, a real
// phone number or id, or anything shaped like an access token or an app secret.
// The check reports what it found and where, never the value itself.

/** Keys whose numbers and digit strings are Unix times, not phone numbers. */
const TIME_KEYS = new Set([
  'time',
  'timestamp',
  'expiration_timestamp',
  'category_update_timestamp',
  'disable_date',
]);

/** A run of 10 to 15 digits, with an optional plus, that is not part of a longer token. */
const PHONE_SHAPE = /(?<![\w+])\+?\d{10,15}(?!\w)/g;

/** 32 hexadecimal digits, the shape of an app secret, and not part of a longer run. */
const SECRET_SHAPE = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/i;

/**
 * What in `value` must not be committed: any of `secrets` (by name), a string
 * shaped like an access token or an app secret, and a phone-number-shaped value
 * that is not one of the scrubber's placeholders. Each finding is a description
 * and a path, never the value.
 */
function findLeaks(
  value: unknown,
  secrets: Readonly<Record<string, string>>,
  path: ReadonlyArray<string | number> = [],
): string[] {
  const where = path.length === 0 ? 'the body' : path.join('.');
  const key = path.at(-1);
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findLeaks(item, secrets, [...path, index]));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([name, item]) =>
      findLeaks(item, secrets, [...path, name]),
    );
  }
  const leaks: string[] = [];
  const timeValue = typeof key === 'string' && TIME_KEYS.has(key);
  if (typeof value === 'string') {
    for (const what of findSecrets(value, secrets)) leaks.push(`${what} at ${where}`);
    if (SECRET_SHAPE.test(value)) leaks.push(`a 32-hex-digit string at ${where}`);
  }
  if ((typeof value === 'string' || typeof value === 'number') && !timeValue) {
    const digits = String(value);
    const phone = [...digits.matchAll(PHONE_SHAPE)].some(
      (match) => !isPlaceholder(match[0].replace(/^\+/, '')),
    );
    if (phone) leaks.push(`a phone-number-shaped value at ${where}`);
  }
  return leaks;
}

/** A synthetic payload that holds one of everything private, as Meta would send it. */
function privatePayload() {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '104251234567890',
        time: 1790000500,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15557654321', phone_number_id: '109876543210123' },
              contacts: [{ profile: { name: 'Real Person' }, wa_id: '15551234567' }],
              messages: [
                {
                  from: '15551234567',
                  id: 'wamid.HBgLMTU1NTEyMzQ1NjcVAgASGBQzQTAx',
                  timestamp: '1790000000',
                  type: 'text',
                  text: { body: 'Call me on +15551234567' },
                },
              ],
              statuses: [
                {
                  id: 'wamid.HBgLMTU1NTEyMzQ1NjcVAgARGBI4NzY1',
                  status: 'sent',
                  timestamp: '1790000001',
                  recipient_id: '15551234567',
                  biz_opaque_callback_data: 'customer-8841',
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

describe('recorded fixtures', () => {
  it('hold no live value, no access token, no app secret and no real phone number', () => {
    const secrets = liveVariables();
    const leaks = listFixtureFiles().flatMap((file) => {
      const text = readFileSync(join(FIXTURES_DIR, file), 'utf8');
      const named = findSecrets(text, secrets).map((what) => `${file}: ${what}`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return [...named, `${file}: is not valid JSON`];
      }
      return [...named, ...findLeaks(parsed, secrets).map((what) => `${file}: ${what}`)];
    });
    expect(leaks).toEqual([]);
  });
});

describe('the leak check', () => {
  const none = {};

  it('finds nothing in a payload the scrubber has cleaned', () => {
    const cleaned = scrub(privatePayload());
    expect(findLeaks(cleaned, none)).toEqual([]);
    expect(WebhookPayloadSchema.safeParse(cleaned).success).toBe(true);
  });

  it('finds the private values in the same payload before it is scrubbed', () => {
    const leaks = findLeaks(privatePayload(), none);
    expect(leaks).toContain(
      'a phone-number-shaped value at entry.0.changes.0.value.messages.0.from',
    );
    expect(leaks).toContain(
      'a phone-number-shaped value at entry.0.changes.0.value.metadata.display_phone_number',
    );
    expect(leaks).toContain(
      'a phone-number-shaped value at entry.0.changes.0.value.messages.0.text.body',
    );
    expect(leaks).toContain('a phone-number-shaped value at entry.0.id');
  });

  it('finds the value of a live variable that is set, by name', () => {
    const secrets = liveVariables({
      MYNA_LIVE_APP_SECRET: 'not-a-real-secret-value',
      MYNA_LIVE_VERIFY_TOKEN: 'not-a-real-verify-token',
      MYNA_RECORD_PORT: '8787',
    });
    expect(Object.keys(secrets)).toEqual(['MYNA_LIVE_APP_SECRET', 'MYNA_LIVE_VERIFY_TOKEN']);
    const body = { note: 'the secret is not-a-real-secret-value, as typed' };
    expect(findLeaks(body, secrets)).toEqual(['MYNA_LIVE_APP_SECRET at note']);
    expect(findLeaks({ note: 'nothing here' }, secrets)).toEqual([]);
  });

  it('does not check variables that are unset or empty', () => {
    expect(liveVariables({ MYNA_LIVE_APP_SECRET: '' })).toEqual({});
    expect(findLeaks({ note: '' }, liveVariables({ MYNA_LIVE_APP_SECRET: '' }))).toEqual([]);
  });

  it('finds a string shaped like a Meta access token', () => {
    const token = `EAA${'Synthetic0token1Value2'.repeat(2)}`;
    expect(findLeaks({ auth: `Bearer ${token}` }, none)).toEqual([
      'an access-token-shaped string at auth',
    ]);
  });

  it('finds a 32-hex-digit string, and only that length', () => {
    const secret = '0123456789abcdef'.repeat(2);
    expect(findLeaks({ value: secret }, none)).toEqual(['a 32-hex-digit string at value']);
    expect(findLeaks({ value: `${secret}0` }, none)).toEqual([]);
    expect(findLeaks({ value: secret.slice(1) }, none)).toEqual([]);
  });

  it('finds a phone-number-shaped string or number that is not a placeholder', () => {
    expect(findLeaks({ from: '15551234567' }, none)).toEqual([
      'a phone-number-shaped value at from',
    ]);
    expect(findLeaks({ from: '+15551234567' }, none)).toHaveLength(1);
    expect(findLeaks({ ids: [15551234567] }, none)).toEqual([
      'a phone-number-shaped value at ids.0',
    ]);
    expect(findLeaks({ body: 'ring 15551234567 today' }, none)).toHaveLength(1);
  });

  it('accepts the scrubber’s placeholders, Unix times and short numbers', () => {
    expect(
      findLeaks(
        {
          display_phone_number: '15550000000',
          from: '15550001111',
          wa_id: '+15550001112',
          phone_number_id: '100000000000001',
          id: '200000000000001',
          media: '300000000000001',
          template: 400000000000001,
          other: '900000000000001',
          time: 1790000500,
          timestamp: '1790000000',
          expiration_timestamp: '1790086400',
          code: 131047,
          latitude: 0,
          wamid: 'wamid.scrubbed1',
        },
        none,
      ),
    ).toEqual([]);
  });

  it('reports where the value is and never the value', () => {
    const leaks = findLeaks({ from: '15551234567' }, none);
    expect(leaks.join('\n')).not.toContain('15551234567');
  });
});
