import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type Fixture,
  findSecrets,
  listFixtureFiles,
  liveVariables,
  loadFixtures,
  writeFixture,
} from './fixtures.js';
import { type LiveEnv, readLiveEnv } from './live-env.js';

const TOKEN = `EAA${'Synthetic0token1Value2'.repeat(3)}`;

const recording: LiveEnv = readLiveEnv({
  MYNA_LIVE: '1',
  MYNA_RECORD: '1',
  MYNA_LIVE_ACCESS_TOKEN: TOKEN,
  MYNA_LIVE_PHONE_NUMBER_ID: '123456789012345',
  MYNA_LIVE_TO: '+447700900123',
});

function fixture(body: unknown): Fixture {
  return {
    meta: {
      method: 'GET',
      endpoint: '/{phone-number-id}',
      graphVersion: 'v25.0',
      schema: 'PhoneNumberInfoSchema',
      recordedOn: '2026-10-01',
    },
    status: 200,
    body,
  };
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'myna-fixtures-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('listFixtureFiles and loadFixtures', () => {
  it('find nothing when the directory does not exist', () => {
    expect(listFixtureFiles(join(root, 'missing'))).toEqual([]);
    expect(loadFixtures(join(root, 'missing'))).toEqual([]);
  });

  it('list .json files in every subdirectory, sorted', () => {
    mkdirSync(join(root, 'media'));
    mkdirSync(join(root, 'messages'));
    writeFileSync(join(root, 'messages', 'send.json'), JSON.stringify(fixture({})));
    writeFileSync(join(root, 'media', 'get.json'), JSON.stringify(fixture({})));
    writeFileSync(join(root, 'media', 'notes.txt'), 'not a fixture');
    expect(listFixtureFiles(root)).toEqual(['media/get.json', 'messages/send.json']);
    expect(loadFixtures(root).map((f) => f.file)).toEqual(['media/get.json', 'messages/send.json']);
  });

  it('reject a fixture without its meta block, naming the file', () => {
    writeFileSync(join(root, 'bad.json'), JSON.stringify({ status: 200, body: {} }));
    expect(() => loadFixtures(root)).toThrow('bad.json');
  });
});

describe('writeFixture', () => {
  it('writes nothing unless recording is on', () => {
    const off = readLiveEnv({});
    expect(writeFixture('messages/send.json', fixture({}), off, root)).toBeUndefined();
    expect(listFixtureFiles(root)).toEqual([]);
  });

  it('writes a scrubbed fixture below the fixtures directory', () => {
    const path = writeFixture(
      'phone-number/get.json',
      fixture({ id: '123456789012345', verified_name: 'Synthetic Shop' }),
      recording,
      root,
    );
    expect(path).toBe(join(root, 'phone-number', 'get.json'));
    const written = JSON.parse(readFileSync(join(root, 'phone-number', 'get.json'), 'utf8'));
    expect(written.body).toEqual({ id: '100000000000001', verified_name: 'Myna Test' });
    expect(loadFixtures(root)).toHaveLength(1);
  });

  it('scrubs the recipient user id wherever it appears, including in an error message', () => {
    const userId = 'BR.7710439921650833';
    const withUserId = readLiveEnv({
      MYNA_LIVE: '1',
      MYNA_RECORD: '1',
      MYNA_LIVE_ACCESS_TOKEN: TOKEN,
      MYNA_LIVE_PHONE_NUMBER_ID: '123456789012345',
      MYNA_LIVE_TO: '+447700900123',
      MYNA_LIVE_TO_USER_ID: userId,
    });
    writeFixture(
      'errors/auth-template.json',
      fixture({ error: { message: `(#131062) ${userId} is not supported`, code: 131062 } }),
      withUserId,
      root,
    );

    const text = readFileSync(join(root, 'errors', 'auth-template.json'), 'utf8');
    expect(text).not.toContain(userId);
    expect(JSON.parse(text).body.error.message).toBe('(#131062) US.scrubbed1 is not supported');
  });

  it.each([
    ['outside the fixtures directory', '../escape.json'],
    ['an absolute path', '/tmp/escape.json'],
    ['not a .json file', 'messages/send.txt'],
  ])('refuses a path %s', (_label, file) => {
    expect(() => writeFixture(file, fixture({}), recording, root)).toThrow('.json files under');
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
    expect(findSecrets('{"id":"100000000000001"}', { MYNA_LIVE_TO: '+447700900123' })).toEqual([]);
  });
});

describe('liveVariables', () => {
  it('returns the MYNA_LIVE_* variables that are set', () => {
    expect(
      liveVariables({ MYNA_LIVE: '1', MYNA_LIVE_TO: '15550001111', MYNA_LIVE_ACCESS_TOKEN: '' }),
    ).toEqual({ MYNA_LIVE_TO: '15550001111' });
  });

  it('returns the recipient user id, which is as private as the recipient number', () => {
    expect(
      liveVariables({ MYNA_LIVE_TO: '15550001111', MYNA_LIVE_TO_USER_ID: 'BR.7710439921650833' }),
    ).toEqual({ MYNA_LIVE_TO: '15550001111', MYNA_LIVE_TO_USER_ID: 'BR.7710439921650833' });
  });

  it('leaves out the template name and language, which are not secret', () => {
    expect(
      liveVariables({
        MYNA_LIVE_TO: '15550001111',
        MYNA_LIVE_UNLISTED_TO: '15550009999',
        MYNA_LIVE_TEMPLATE_NAME: 'hello_world',
        MYNA_LIVE_TEMPLATE_LANGUAGE: 'en_US',
      }),
    ).toEqual({ MYNA_LIVE_TO: '15550001111', MYNA_LIVE_UNLISTED_TO: '15550009999' });
  });
});
