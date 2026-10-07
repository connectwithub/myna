import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RecordedWebhook } from '../../src/simulator/types.js';
import {
  base64Texts,
  FIXTURES_DIR,
  findSecrets,
  listFixtureFiles,
  liveVariables,
  loadFixtures,
  writeFixture,
} from './fixtures.js';

const TOKEN = `EAA${'Synthetic0token1Value2'.repeat(3)}`;
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

function recording(events: RecordedWebhook['meta']['events'] = ['message.text']): RecordedWebhook {
  return {
    meta: { recordedOn: '2026-10-01', receivedAt: '2026-10-01T12:00:00.000Z', events },
    body: { object: 'whatsapp_business_account', entry: [] },
  };
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'myna-webhook-fixtures-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('FIXTURES_DIR', () => {
  it('is the test/fixtures folder of this package', () => {
    expect(FIXTURES_DIR.replaceAll('\\', '/')).toMatch(/packages\/webhooks\/test\/fixtures\/$/);
  });
});

describe('listFixtureFiles and loadFixtures', () => {
  it('find nothing when the directory does not exist', () => {
    expect(listFixtureFiles(join(root, 'missing'))).toEqual([]);
    expect(loadFixtures(join(root, 'missing'))).toEqual([]);
  });

  it('read .json files in every subdirectory as recorded webhooks, sorted', () => {
    mkdirSync(join(root, 'statuses'));
    mkdirSync(join(root, 'messages'));
    writeFileSync(join(root, 'statuses', 'read.json'), JSON.stringify(recording(['status.read'])));
    writeFileSync(join(root, 'messages', 'text.json'), JSON.stringify(recording()));
    writeFileSync(join(root, 'messages', 'notes.txt'), 'not a fixture');
    expect(listFixtureFiles(root)).toEqual(['messages/text.json', 'statuses/read.json']);
    const loaded = loadFixtures(root);
    expect(loaded.map((fixture) => fixture.file)).toEqual([
      'messages/text.json',
      'statuses/read.json',
    ]);
    expect(loaded[1]?.meta.events).toEqual(['status.read']);
  });

  it('name a file that fails the format check', () => {
    writeFileSync(join(root, 'bad.json'), JSON.stringify({ body: {} }));
    expect(() => loadFixtures(root)).toThrow('Fixture bad.json is not a recorded webhook: meta');
  });

  it('name a file that is not JSON', () => {
    writeFileSync(join(root, 'broken.json'), '{');
    expect(() => loadFixtures(root)).toThrow('Fixture broken.json is not valid JSON');
  });
});

describe('writeFixture', () => {
  it('writes a recording below the fixtures directory and reads back the same', () => {
    const path = writeFixture('messages/text.json', recording(), {}, root);
    expect(path).toBe(join(root, 'messages', 'text.json'));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(recording());
    expect(loadFixtures(root)).toEqual([{ ...recording(), file: 'messages/text.json' }]);
  });

  it.each([
    ['outside the fixtures directory', '../escape.json'],
    ['an absolute path', '/tmp/escape.json'],
    ['not a .json file', 'messages/text.txt'],
  ])('refuses a path %s', (_name, file) => {
    expect(() => writeFixture(file, recording(), {}, root)).toThrow('.json files under');
  });

  it('refuses a recording that fails the format check', () => {
    const bad = { ...recording(), meta: { recordedOn: 'today' } } as RecordedWebhook;
    expect(() => writeFixture('bad.json', bad, {}, root)).toThrow('meta.recordedOn');
    expect(listFixtureFiles(root)).toEqual([]);
  });

  it('refuses to write a secret or a token, naming only what it found', () => {
    const leaky: RecordedWebhook = {
      ...recording(),
      body: { object: 'whatsapp_business_account', entry: [], note: `x ${TOKEN}` },
    };
    expect(() => writeFixture('leak.json', leaky, {}, root)).toThrow(
      'it still holds an access-token-shaped string',
    );
    const secret: RecordedWebhook = {
      ...recording(),
      body: { object: 'whatsapp_business_account', entry: [], note: 'synthetic-app-secret' },
    };
    expect(() =>
      writeFixture('leak.json', secret, { MYNA_LIVE_APP_SECRET: 'synthetic-app-secret' }, root),
    ).toThrow(/still holds MYNA_LIVE_APP_SECRET$/);
    expect(listFixtureFiles(root)).toEqual([]);
  });
});

describe('writeFixture and text hidden in base64', () => {
  const card = b64(
    'BEGIN:VCARD\nFN:Sample Person\nTEL;type=CELL;waid=447700900456:+44 7700 900456\nEND:VCARD',
  );
  const holding = (note: string): RecordedWebhook => ({
    ...recording(),
    body: { object: 'whatsapp_business_account', entry: [], note },
  });

  it('refuses a recording whose base64 holds a live value, naming only what it found', () => {
    let message = '';
    try {
      writeFixture('card.json', holding(card), { MYNA_LIVE_TO: '+447700900456' }, root);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('it still holds MYNA_LIVE_TO in base64');
    for (const value of [card, '447700900456', 'Sample Person']) {
      expect(message).not.toContain(value);
    }
    expect(listFixtureFiles(root)).toEqual([]);
  });

  it('refuses a number that is not a placeholder even when no live value is set', () => {
    expect(() => writeFixture('card.json', holding(card), {}, root)).toThrow(
      'it still holds a phone-number-shaped value in base64',
    );
    expect(listFixtureFiles(root)).toEqual([]);
  });

  it('writes a recording whose base64 holds only placeholders', () => {
    const clean = b64('BEGIN:VCARD\nFN:Test User\nTEL;type=CELL:+15550001111\nEND:VCARD');
    const live = { MYNA_LIVE_TO: '+447700900456' };
    expect(listFixtureFiles(root)).toEqual([]);
    writeFixture('card.json', holding(clean), live, root);
    expect(listFixtureFiles(root)).toEqual(['card.json']);
  });
});

describe('findSecrets', () => {
  it('names a live value found in the text, with or without its plus sign', () => {
    expect(findSecrets('{"wa_id":"447700900123"}', { MYNA_LIVE_TO: '+447700900123' })).toEqual([
      'MYNA_LIVE_TO',
    ]);
  });

  it('flags an access-token-shaped string without naming its value', () => {
    const found = findSecrets(`{"note":"${TOKEN}"}`, {});
    expect(found).toEqual(['an access-token-shaped string']);
    expect(found.join()).not.toContain(TOKEN);
  });

  it('finds nothing in clean text', () => {
    expect(findSecrets('{"id":"100000000000001"}', { MYNA_LIVE_APP_SECRET: 'x-secret' })).toEqual(
      [],
    );
  });
});

describe('findSecrets in base64', () => {
  const LIVE = { MYNA_LIVE_TO: '+447700900456' };

  it('finds a live value inside base64 and says so', () => {
    expect(findSecrets(`{"vcard":"${b64('waid=447700900456 and more text')}"}`, LIVE)).toEqual([
      'MYNA_LIVE_TO in base64',
      'a phone-number-shaped value in base64',
    ]);
    const other = { MYNA_LIVE_VERIFY_TOKEN: 'synthetic-verify-token' };
    expect(findSecrets(b64('the token is synthetic-verify-token.'), other)).toEqual([
      'MYNA_LIVE_VERIFY_TOKEN in base64',
    ]);
  });

  it('compares phone numbers by their digits, however they are spaced', () => {
    for (const written of [
      '+44 7700 900456',
      '(+44) 7700-900-456',
      '44.7700.900456',
      '447700900456',
      '+447700900456',
    ]) {
      expect(findSecrets(`tel ${written} end`, LIVE)).toEqual(['MYNA_LIVE_TO']);
      expect(findSecrets(b64(`tel ${written} end`), LIVE)).toContain('MYNA_LIVE_TO in base64');
    }
    expect(findSecrets('tel 44 7700 900457 end', LIVE)).toEqual([]);
  });

  it('finds an access-token-shaped string and a 32-hex-digit string inside base64', () => {
    expect(findSecrets(b64(`key ${TOKEN}`), {})).toEqual([
      'an access-token-shaped string in base64',
    ]);
    expect(findSecrets(b64(`key ${'0123456789abcdef'.repeat(2)}`), {})).toEqual([
      'a 32-hex-digit string in base64',
    ]);
  });

  it('finds a phone-number-shaped run, written plainly or with spaces, that is not a placeholder', () => {
    expect(findSecrets(b64('waid=447700900456'), {})).toEqual([
      'a phone-number-shaped value in base64',
    ]);
    expect(findSecrets(b64('TEL:+44 (7700) 900-456'), {})).toEqual([
      'a phone-number-shaped value in base64',
    ]);
    expect(findSecrets(b64('TEL;type=CELL;waid=15550001111:+15550001111'), LIVE)).toEqual([]);
    expect(findSecrets(b64('REV:20261001T120000Z and BDAY:2000-01-01'), {})).toEqual([]);
  });

  it('never reports a value or its encoding', () => {
    const encoded = b64('waid=447700900456');
    const found = findSecrets(encoded, LIVE).join();
    expect(found).not.toContain('447700900456');
    expect(found).not.toContain(encoded);
  });

  it('decodes base64 inside base64, a few levels deep', () => {
    expect(findSecrets(b64(b64('waid=447700900456')), LIVE)).toContain('MYNA_LIVE_TO in base64');
    let wrapped = 'waid=447700900456';
    for (let level = 0; level < 5; level += 1) wrapped = b64(wrapped);
    expect(findSecrets(wrapped, LIVE)).toEqual([]);
  });

  it('skips binary data and text that is only shaped like base64', () => {
    const digest = createHash('sha256').update('a made-up file').digest();
    for (const value of [
      digest.toString('base64'),
      digest.toString('hex'),
      Buffer.from([
        0xff, 0xfe, 0x00, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88,
      ]).toString('base64'),
      'whatsapp_business_account',
      'message_template_status_update',
    ]) {
      expect(findSecrets(`{"value":"${value}"}`, LIVE)).toEqual([]);
    }
  });
});

describe('base64Texts', () => {
  const text = 'BEGIN:VCARD\nFN:Sample Person\nEND:VCARD>>>???';

  it('decodes standard, URL-safe, padded and unpadded base64', () => {
    const standard = Buffer.from(text).toString('base64');
    const urlSafe = Buffer.from(text).toString('base64url');
    expect(standard).toMatch(/[+/]/);
    expect(urlSafe).toMatch(/[-_]/);
    for (const encoded of [standard, urlSafe, standard.replace(/=+$/, '')]) {
      expect(base64Texts(encoded)).toEqual([text]);
    }
    expect(base64Texts(b64('sixteen chars...'))).toEqual(['sixteen chars...']);
  });

  it('finds every run in a longer text, such as JSON, and none in plain words', () => {
    const json = JSON.stringify({
      a: b64('first hidden text'),
      b: 'plain words',
      c: b64('second hidden text'),
    });
    expect(base64Texts(json)).toEqual(['first hidden text', 'second hidden text']);
    expect(base64Texts('plain words, numbers 15551234567 and a-b-c')).toEqual([]);
    expect(base64Texts('')).toEqual([]);
  });

  it('ignores a run shorter than 16 characters', () => {
    expect(base64Texts(b64('ten chars!'))).toHaveLength(1);
    expect(base64Texts(b64('nine char'))).toEqual([]);
  });

  it('skips a run that cannot be base64, and bytes that are not mostly text', () => {
    expect(base64Texts('A'.repeat(17))).toEqual([]);
    expect(base64Texts('A'.repeat(20))).toEqual([]);
    expect(
      base64Texts(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]).toString('base64')),
    ).toEqual([]);
    expect(
      base64Texts(
        Buffer.from([0xc3, 0x28, 0xa0, 0xa1, 0xe2, 0x28, 0xa1, 0xf0, 0x28, 0x8c]).toString(
          'base64',
        ),
      ),
    ).toEqual([]);
  });

  it('keeps text with a few control characters or accents', () => {
    const accented = 'Café Zoë, résumé\tand\nmore';
    expect(base64Texts(b64(accented))).toEqual([accented]);
  });
});

describe('liveVariables', () => {
  it('returns the MYNA_LIVE_* variables that are set', () => {
    expect(
      liveVariables({
        MYNA_LIVE: '1',
        MYNA_RECORD_PORT: '8787',
        MYNA_LIVE_APP_SECRET: 'synthetic-app-secret',
        MYNA_LIVE_VERIFY_TOKEN: '',
      }),
    ).toEqual({ MYNA_LIVE_APP_SECRET: 'synthetic-app-secret' });
  });
});
