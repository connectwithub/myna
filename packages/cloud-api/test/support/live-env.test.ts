import { describe, expect, it } from 'vitest';
import { readLiveEnv } from './live-env.js';

const required = {
  MYNA_LIVE: '1',
  MYNA_LIVE_ACCESS_TOKEN: 'synthetic-token',
  MYNA_LIVE_PHONE_NUMBER_ID: '123456789012345',
  MYNA_LIVE_TO: '15550001111',
};

describe('readLiveEnv', () => {
  it('is off, with empty values, when nothing is set', () => {
    expect(readLiveEnv({})).toEqual({
      enabled: false,
      record: false,
      recordTemplates: false,
      accessToken: '',
      phoneNumberId: '',
      to: '',
      businessAccountId: undefined,
    });
  });

  it('is on with MYNA_LIVE=1 and the token, phone-number id and recipient', () => {
    expect(readLiveEnv(required)).toMatchObject({
      enabled: true,
      record: false,
      accessToken: 'synthetic-token',
      phoneNumberId: '123456789012345',
      to: '15550001111',
    });
  });

  it.each([
    ['MYNA_LIVE is not 1', { ...required, MYNA_LIVE: 'true' }],
    ['the token is missing', { ...required, MYNA_LIVE_ACCESS_TOKEN: '' }],
    ['the phone-number id is missing', { ...required, MYNA_LIVE_PHONE_NUMBER_ID: undefined }],
    ['the recipient is missing', { ...required, MYNA_LIVE_TO: '' }],
  ])('stays off when %s', (_label, env) => {
    const live = readLiveEnv(env);
    expect(live.enabled).toBe(false);
    expect(live.accessToken).toBe('');
  });

  it('records only when live and MYNA_RECORD=1', () => {
    expect(readLiveEnv({ ...required, MYNA_RECORD: '1' }).record).toBe(true);
    expect(readLiveEnv({ MYNA_RECORD: '1' }).record).toBe(false);
  });

  it('records templates only with MYNA_RECORD_TEMPLATES=1, recording on and a business account', () => {
    const all = {
      ...required,
      MYNA_RECORD: '1',
      MYNA_RECORD_TEMPLATES: '1',
      MYNA_LIVE_BUSINESS_ACCOUNT_ID: '987654321098765',
    };
    expect(readLiveEnv(all)).toMatchObject({
      recordTemplates: true,
      businessAccountId: '987654321098765',
    });
    expect(readLiveEnv({ ...all, MYNA_RECORD: undefined }).recordTemplates).toBe(false);
    expect(readLiveEnv({ ...all, MYNA_RECORD_TEMPLATES: undefined }).recordTemplates).toBe(false);
    expect(readLiveEnv({ ...all, MYNA_LIVE_BUSINESS_ACCOUNT_ID: '' }).recordTemplates).toBe(false);
  });
});
