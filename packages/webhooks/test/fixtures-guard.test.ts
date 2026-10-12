import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { WebhookPayloadSchema } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import {
  FIXTURES_DIR,
  findSecrets,
  listFixtureFiles,
  liveVariables,
  PHONE_SHAPE,
  SECRET_SHAPE,
} from './support/fixtures.js';
import { isPlaceholder, PLACEHOLDERS, scrub } from './support/scrub.js';

// Recorded webhooks are committed, so none may hold a live credential, a real
// phone number or id, or anything shaped like an access token or an app secret.
// The check reports what it found and where, never the value itself. The webhooks
// written by hand from Meta's documentation are held to the same rules.

/** `packages/webhooks/test/documented/`. */
const DOCUMENTED_DIR = fileURLToPath(new URL('./documented/', import.meta.url));

/** Keys whose numbers and digit strings are Unix times, not phone numbers. */
const TIME_KEYS = new Set([
  'time',
  'timestamp',
  'expiration_timestamp',
  'category_update_timestamp',
  'disable_date',
]);

/**
 * What in `value` must not be committed: any of `secrets` (by name), a string
 * shaped like an access token or an app secret, and a phone-number-shaped value
 * that is not one of the scrubber's placeholders, in the string itself or in text
 * hidden in base64 (see `findSecrets`). Each finding is a description and a path,
 * never the value.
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

/**
 * What in the JSON files below `root` must not be committed, one line per finding,
 * each naming the file. A file that is not JSON is a finding too.
 */
function leaksBelow(root: string, secrets: Readonly<Record<string, string>>): string[] {
  return listFixtureFiles(root).flatMap((file) => {
    const text = readFileSync(join(root, file), 'utf8');
    const named = findSecrets(text, secrets).map((what) => `${file}: ${what}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return [...named, `${file}: is not valid JSON`];
    }
    return [...named, ...findLeaks(parsed, secrets).map((what) => `${file}: ${what}`)];
  });
}

describe('recorded fixtures', () => {
  it('hold no live value, no access token, no app secret and no real phone number', () => {
    expect(leaksBelow(FIXTURES_DIR, liveVariables())).toEqual([]);
  });
});

describe('documented fixtures', () => {
  it('are there to be checked', () => {
    expect(listFixtureFiles(DOCUMENTED_DIR).length).toBeGreaterThan(0);
  });

  it('hold no live value, no access token, no app secret and no real phone number', () => {
    expect(leaksBelow(DOCUMENTED_DIR, liveVariables())).toEqual([]);
  });

  it('are made of the scrubber’s placeholders: scrubbing a body changes nothing', () => {
    const changed = listFixtureFiles(DOCUMENTED_DIR).filter((file) => {
      const { body } = JSON.parse(readFileSync(join(DOCUMENTED_DIR, file), 'utf8')) as {
        body: unknown;
      };
      return !isDeepStrictEqual(scrub(body), body);
    });
    expect(changed).toEqual([]);
  });

  it('would notice a body that holds a real value, which scrubbing changes', () => {
    const body = privatePayload();
    expect(isDeepStrictEqual(scrub(body), body)).toBe(false);
    expect(isDeepStrictEqual(scrub(scrub(body)), scrub(body))).toBe(true);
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

// A shared contact carries a vCard that repeats its name and number inside base64, so
// a check that reads only plain strings cannot see them.
describe('the leak check on text hidden in base64', () => {
  const none = {};
  // Made-up values: a number in the range reserved for drama, a name, a token shape.
  const LIVE_NUMBER = '+447700900456';
  const TOKEN = `EAAfake${'0123456789'.repeat(3)}`;
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  const vcardWith = (tel: string) =>
    [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'N:;Sample Person;;;',
      'FN:Sample Person',
      tel,
      'END:VCARD',
    ].join('\n');

  function sharedContact(vcard: string) {
    const payload = privatePayload();
    const value = payload.entry[0]?.changes[0]?.value as Record<string, unknown>;
    value.messages = [
      {
        from: '15551234567',
        id: 'wamid.HBgLMTU1NTEyMzQ1NjcVAgASGBQzQTAx',
        timestamp: '1790000000',
        type: 'contacts',
        contacts: [
          {
            name: { formatted_name: 'Sample Person' },
            phones: [{ phone: '+44 7700 900456', wa_id: '447700900456' }],
            vcard,
            origin: 'contact_share',
          },
        ],
      },
    ];
    return payload;
  }

  it('finds nothing in a shared contact the scrubber has cleaned, vCard included', () => {
    const vcard = b64(vcardWith('TEL;type=CELL;waid=447700900456:+44 7700 900456'));
    const original = sharedContact(vcard);
    expect(findLeaks(original, none)).toContain(
      'a phone-number-shaped value in base64 at entry.0.changes.0.value.messages.0.contacts.0.vcard',
    );
    const cleaned = scrub(original);
    expect(findLeaks(cleaned, none)).toEqual([]);
    expect(findLeaks(cleaned, { MYNA_LIVE_TO: LIVE_NUMBER })).toEqual([]);
    expect(WebhookPayloadSchema.safeParse(cleaned).success).toBe(true);
  });

  it('finds a live phone number hidden in base64, as digits after waid= and spaced', () => {
    const live = { MYNA_LIVE_TO: LIVE_NUMBER };
    const digits = b64(vcardWith('TEL;type=CELL;waid=447700900456'));
    expect(findLeaks({ vcard: digits }, live)).toEqual([
      'MYNA_LIVE_TO in base64 at vcard',
      'a phone-number-shaped value in base64 at vcard',
    ]);
    for (const spelled of ['+44 7700 900456', '+44 (7700) 900-456', '44 7700 900456']) {
      const spaced = b64(vcardWith(`TEL;type=CELL:${spelled}`));
      expect(findLeaks({ vcard: spaced }, live)).toContain('MYNA_LIVE_TO in base64 at vcard');
    }
    // Without a live value to compare with, the number is still recognised by its shape.
    const spaced = b64(vcardWith('TEL;type=CELL:+44 7700 900456'));
    expect(findLeaks({ vcard: spaced }, none)).toEqual([
      'a phone-number-shaped value in base64 at vcard',
    ]);
  });

  it('finds a live token hidden in base64, in the standard and the URL-safe alphabet', () => {
    const text = `Authorization: Bearer ${TOKEN} >>>???`;
    const standard = Buffer.from(text).toString('base64');
    const urlSafe = Buffer.from(text).toString('base64url');
    expect(standard).toMatch(/[+/]/);
    expect(urlSafe).toMatch(/[-_]/);
    const live = { MYNA_LIVE_ACCESS_TOKEN: TOKEN };
    for (const encoded of [standard, urlSafe, standard.replace(/=+$/, '')]) {
      expect(findLeaks({ header: encoded }, live)).toEqual([
        'MYNA_LIVE_ACCESS_TOKEN in base64 at header',
        'an access-token-shaped string in base64 at header',
      ]);
    }
    expect(findLeaks({ header: standard }, none)).toEqual([
      'an access-token-shaped string in base64 at header',
    ]);
  });

  it('finds a 32-hex-digit string hidden in base64', () => {
    const secret = '0123456789abcdef'.repeat(2);
    expect(findLeaks({ note: b64(`secret=${secret}`) }, none)).toEqual([
      'a 32-hex-digit string in base64 at note',
    ]);
  });

  it('reports where the value is and never the value or its encoding', () => {
    const encoded = b64(vcardWith('TEL;type=CELL;waid=447700900456'));
    const text = findLeaks({ vcard: encoded }, { MYNA_LIVE_TO: LIVE_NUMBER }).join('\n');
    for (const value of [encoded, '447700900456', 'Sample Person']) {
      expect(text).not.toContain(value);
    }
  });

  it('accepts the scrubber’s placeholders inside base64, and ordinary short strings', () => {
    const card = PLACEHOLDERS.vcard(PLACEHOLDERS.name(2), [
      `+${PLACEHOLDERS.phoneNumber(1)}`,
      PLACEHOLDERS.phoneNumber(2),
    ]);
    expect(
      findLeaks(
        {
          vcard: card,
          origin: 'contact_share',
          body: 'scrubbed text 1',
          name: 'Test User 2',
          note: 'shorter than sixteen',
          short: 'QUJDREVGRw==',
          field: 'whatsapp_business_account',
          wamid: 'wamid.scrubbed1',
        },
        { MYNA_LIVE_TO: LIVE_NUMBER },
      ),
    ).toEqual([]);
    expect(isPlaceholder(PLACEHOLDERS.phoneNumber(1))).toBe(true);
  });

  it('does not choke on base64 that is binary, such as hashes and random-looking bytes', () => {
    const bytes = Uint8Array.from({ length: 96 }, (_, i) => (i * 167 + 29) % 256);
    const hash = createHash('sha256').update('a made-up file');
    const digest = hash.digest();
    const values = [
      Buffer.from(bytes).toString('base64'),
      Buffer.from(bytes).toString('base64url'),
      digest.toString('base64'),
      digest.toString('base64url'),
      digest.toString('hex'),
      Buffer.from([
        0xff, 0xfe, 0xfd, 0xfc, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
      ]).toString('base64'),
      'A'.repeat(64),
      '='.repeat(20),
      `${'Zm9v'.repeat(8)}=`,
    ];
    const live = { MYNA_LIVE_TO: LIVE_NUMBER, MYNA_LIVE_ACCESS_TOKEN: TOKEN };
    for (const value of values) expect(findLeaks({ value }, live)).toEqual([]);
  });
});
