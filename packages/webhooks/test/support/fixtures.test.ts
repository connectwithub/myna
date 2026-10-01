import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RecordedWebhook } from '../../src/simulator/types.js';
import {
  FIXTURES_DIR,
  findSecrets,
  listFixtureFiles,
  liveVariables,
  loadFixtures,
  writeFixture,
} from './fixtures.js';

const TOKEN = `EAA${'Synthetic0token1Value2'.repeat(3)}`;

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
