import { describe, expect, it } from 'vitest';
import { DEFAULT_RECORD_PORT, DEFAULT_RECORD_SECONDS, readLiveEnv } from './live-env.js';

const recording = {
  MYNA_LIVE: '1',
  MYNA_RECORD: '1',
  MYNA_LIVE_APP_SECRET: 'synthetic-app-secret',
  MYNA_LIVE_VERIFY_TOKEN: 'synthetic-verify-token',
};

describe('readLiveEnv', () => {
  it('is off, with empty values and the default port and duration, when nothing is set', () => {
    expect(readLiveEnv({})).toEqual({
      enabled: false,
      record: false,
      reply: false,
      appSecret: '',
      verifyToken: '',
      accessToken: '',
      phoneNumberId: '',
      port: 8787,
      seconds: 300,
    });
    expect([DEFAULT_RECORD_PORT, DEFAULT_RECORD_SECONDS]).toEqual([8787, 300]);
  });

  it('records with MYNA_LIVE=1, MYNA_RECORD=1, the app secret and the verify token', () => {
    expect(readLiveEnv(recording)).toMatchObject({
      enabled: true,
      record: true,
      reply: false,
      appSecret: 'synthetic-app-secret',
      verifyToken: 'synthetic-verify-token',
    });
  });

  it.each([
    ['MYNA_LIVE is not 1', { ...recording, MYNA_LIVE: 'true' }],
    ['MYNA_RECORD is missing', { ...recording, MYNA_RECORD: undefined }],
    ['the app secret is missing', { ...recording, MYNA_LIVE_APP_SECRET: '' }],
    ['the verify token is missing', { ...recording, MYNA_LIVE_VERIFY_TOKEN: undefined }],
  ])('does not record when %s, and keeps the secrets out', (_name, env) => {
    const live = readLiveEnv(env);
    expect(live.record).toBe(false);
    expect(live.appSecret).toBe('');
    expect(live.verifyToken).toBe('');
  });

  it('replies only while recording, with the access token and phone-number id', () => {
    const replying = {
      ...recording,
      MYNA_LIVE_ACCESS_TOKEN: 'synthetic-token',
      MYNA_LIVE_PHONE_NUMBER_ID: '123456789012345',
    };
    expect(readLiveEnv(replying)).toMatchObject({
      reply: true,
      accessToken: 'synthetic-token',
      phoneNumberId: '123456789012345',
    });
    expect(readLiveEnv({ ...replying, MYNA_RECORD: undefined })).toMatchObject({
      reply: false,
      accessToken: '',
      phoneNumberId: '',
    });
    expect(readLiveEnv({ ...replying, MYNA_LIVE_PHONE_NUMBER_ID: '' }).reply).toBe(false);
  });

  it('reads the port and the duration', () => {
    expect(readLiveEnv({ MYNA_RECORD_PORT: '9000', MYNA_RECORD_SECONDS: '60' })).toMatchObject({
      port: 9000,
      seconds: 60,
    });
  });

  it.each([
    ['MYNA_RECORD_PORT', 'abc'],
    ['MYNA_RECORD_PORT', '0'],
    ['MYNA_RECORD_PORT', '70000'],
    ['MYNA_RECORD_SECONDS', '-5'],
    ['MYNA_RECORD_SECONDS', '1.5'],
  ])('refuses %s=%s, naming the variable', (name, value) => {
    expect(() => readLiveEnv({ [name]: value })).toThrow(name);
  });
});
