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
      unlistedTo: undefined,
      toUserId: undefined,
      templateName: 'hello_world',
      templateLanguage: 'en_US',
    });
  });

  it('reads the template to send, defaulting to the hello_world sample in en_US', () => {
    expect(readLiveEnv(required)).toMatchObject({
      templateName: 'hello_world',
      templateLanguage: 'en_US',
    });
    expect(
      readLiveEnv({
        ...required,
        MYNA_LIVE_TEMPLATE_NAME: 'order_update',
        MYNA_LIVE_TEMPLATE_LANGUAGE: 'pt_BR',
      }),
    ).toMatchObject({ templateName: 'order_update', templateLanguage: 'pt_BR' });
  });

  it('reads the unlisted recipient only when live', () => {
    const env = { ...required, MYNA_LIVE_UNLISTED_TO: '15550009999' };
    expect(readLiveEnv(env).unlistedTo).toBe('15550009999');
    expect(readLiveEnv({ ...env, MYNA_LIVE: undefined }).unlistedTo).toBeUndefined();
    expect(readLiveEnv(required).unlistedTo).toBeUndefined();
  });

  it('reads the recipient user id only when live', () => {
    const env = { ...required, MYNA_LIVE_TO_USER_ID: 'US.4821093716550274' };
    expect(readLiveEnv(env).toUserId).toBe('US.4821093716550274');
    expect(readLiveEnv({ ...env, MYNA_LIVE: undefined }).toUserId).toBeUndefined();
    expect(readLiveEnv({ ...env, MYNA_LIVE_TO_USER_ID: '' }).toUserId).toBeUndefined();
    expect(readLiveEnv(required).toUserId).toBeUndefined();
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
