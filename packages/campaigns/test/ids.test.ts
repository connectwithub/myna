import { LIMITS } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import {
  defaultRecipientKey,
  encodeCallbackData,
  enqueueJobId,
  isCampaignId,
  isId,
  isRecipientKey,
  MAX_CALLBACK_DATA_LENGTH,
  MAX_RUN_ATTEMPT,
  numberBucketKey,
  parseCallbackData,
  redisKeys,
  sendJobId,
  tenantBucketKey,
} from '../src/ids.js';

const LONGEST_ID = 'C'.repeat(64);
const LONGEST_KEY = `${'k'.repeat(120)}.@+=-_A9`;

describe('ids and keys', () => {
  it('accepts ids and keys in their alphabets and lengths only', () => {
    expect(LONGEST_KEY).toHaveLength(128);
    expect(isId(LONGEST_ID)).toBe(true);
    expect(isCampaignId('spring-sale_2026')).toBe(true);
    expect(isRecipientKey(LONGEST_KEY)).toBe(true);
    expect(isRecipientKey('a.b@c+d=e')).toBe(true);
    for (const bad of ['', 'a:b', 'a|b', 'a*', 'a?', 'a[b', 'a b', `${LONGEST_ID}x`, 'é']) {
      expect(isId(bad), bad).toBe(false);
    }
    for (const bad of ['', 'a:b', 'a|b', 'a*', 'a?', 'a[b', 'a b', `${LONGEST_KEY}x`, 'a/b']) {
      expect(isRecipientKey(bad), bad).toBe(false);
    }
    expect(isId(42)).toBe(false);
  });

  it('reserves the words the shared Redis keys use', () => {
    for (const word of ['scheduled', 'active', 'parked', 'message', 'bucket']) {
      expect(isId(word)).toBe(true);
      expect(isCampaignId(word)).toBe(false);
    }
  });

  it('keys a recipient by the digits of its number by default', () => {
    expect(defaultRecipientKey('+1 (555) 000-1234')).toBe('15550001234');
  });
});

describe('job ids', () => {
  const ref = { campaignId: LONGEST_ID, runAttempt: MAX_RUN_ATTEMPT, recipientKey: LONGEST_KEY };

  it('builds send and enqueuer job ids without a colon', () => {
    const send = sendJobId(ref);
    expect(send).toBe(`s|${LONGEST_ID}|${MAX_RUN_ATTEMPT}|${LONGEST_KEY}`);
    expect(send).not.toContain(':');
    expect(enqueueJobId('c1', 1, 2)).toBe('e|c1|1|2');
    expect(sendJobId({ campaignId: 'c1', runAttempt: 1, recipientKey: 'a.b@c+d=e' })).toBe(
      's|c1|1|a.b@c+d=e',
    );
  });

  it('refuses parts that would break the format', () => {
    expect(() => sendJobId({ ...ref, campaignId: 'a|b' })).toThrow(RangeError);
    expect(() => sendJobId({ ...ref, recipientKey: 'a:b' })).toThrow(RangeError);
    expect(() => sendJobId({ ...ref, runAttempt: 0 })).toThrow(RangeError);
    expect(() => sendJobId({ ...ref, runAttempt: 1.5 })).toThrow(RangeError);
    expect(() => enqueueJobId('c1', 1, 0)).toThrow(RangeError);
    expect(() => enqueueJobId('active', 1, 1)).toThrow(RangeError);
  });
});

describe('callback data', () => {
  it('fits the limit for the longest id, attempt and key, and reads back the same parts', () => {
    const ref = { campaignId: LONGEST_ID, runAttempt: MAX_RUN_ATTEMPT, recipientKey: LONGEST_KEY };
    const data = encodeCallbackData(ref);
    expect(data).toHaveLength(MAX_CALLBACK_DATA_LENGTH);
    expect(MAX_CALLBACK_DATA_LENGTH).toBe(208);
    expect(data.length).toBeLessThanOrEqual(LIMITS.callbackData);
    expect(parseCallbackData(data)).toEqual(ref);
    expect(
      parseCallbackData(
        encodeCallbackData({ campaignId: 'c1', runAttempt: 1, recipientKey: 'r7' }),
      ),
    ).toEqual({
      campaignId: 'c1',
      runAttempt: 1,
      recipientKey: 'r7',
    });
  });

  it.each([
    ['nothing', undefined],
    ['an empty string', ''],
    ['foreign data', 'order-42'],
    ['another tag', 'mc2|c1|1|r1'],
    ['five parts', 'mc1|c1|1|r1|x'],
    ['three parts', 'mc1|c1|1'],
    ['a zero attempt', 'mc1|c1|0|r1'],
    ['a padded attempt', 'mc1|c1|01|r1'],
    ['an attempt that is not a number', 'mc1|c1|one|r1'],
    ['an attempt too long', 'mc1|c1|12345678901|r1'],
    ['a bad campaign id', 'mc1|c 1|1|r1'],
    ['a reserved campaign id', 'mc1|bucket|1|r1'],
    ['a bad key', 'mc1|c1|1|r:1'],
    ['an empty key', 'mc1|c1|1|'],
    ['an overlong string', `mc1|c1|1|${'k'.repeat(600)}`],
  ])('reads %s as not Myna’s', (_, value) => {
    expect(parseCallbackData(value)).toBeUndefined();
  });
});

describe('bucket keys', () => {
  it('names the buckets of a number and a tenant', () => {
    expect(numberBucketKey('100000000000001')).toBe('number:100000000000001');
    expect(tenantBucketKey('acme')).toBe('tenant:acme');
    expect(() => numberBucketKey('1:2')).toThrow(RangeError);
    expect(() => tenantBucketKey('')).toThrow(RangeError);
  });
});

describe('redisKeys', () => {
  it('builds the shared and campaign keys under the default prefix', () => {
    const keys = redisKeys();
    expect(keys.prefix).toBe('myna:campaigns');
    expect(keys.scheduled).toBe('myna:campaigns:scheduled');
    expect(keys.active).toBe('myna:campaigns:active');
    expect(keys.parked('wamid.X=')).toBe('myna:campaigns:parked:wamid.X=');
    expect(keys.message('wamid.X=')).toBe('myna:campaigns:message:wamid.X=');
    expect(keys.bucket('number:100000000000001')).toBe(
      'myna:campaigns:bucket:number:100000000000001',
    );
    expect(keys.campaign('c1', 'run')).toBe('myna:campaigns:c1:run');
    expect(keys.campaign('c1', 1, 'r', 'a.b@c')).toBe('myna:campaigns:c1:1:r:a.b@c');
    expect(keys.campaignPattern('c1')).toBe('myna:campaigns:c1:*');
  });

  it('keeps one campaign’s pattern from matching another campaign’s keys', () => {
    const keys = redisKeys('t:{x}');
    const pattern = keys.campaignPattern('c1');
    const matches = (key: string) =>
      new RegExp(`^${pattern.replace(/[{}.]/g, '\\$&').replace('*', '.*')}$`).test(key);
    expect(matches(keys.campaign('c1', 'run'))).toBe(true);
    expect(matches(keys.campaign('c10', 'run'))).toBe(false);
    expect(matches(keys.scheduled)).toBe(false);
  });

  it('refuses prefixes and ids that would widen a pattern', () => {
    for (const prefix of ['', 'a*', 'a?', 'a[1]', 'a\\b', 'a|b', 'a b']) {
      expect(() => redisKeys(prefix), prefix).toThrow(RangeError);
    }
    const keys = redisKeys();
    expect(() => keys.campaign('c*')).toThrow(RangeError);
    expect(() => keys.campaignPattern('')).toThrow(RangeError);
    expect(() => keys.campaignPattern('bucket')).toThrow(RangeError);
    expect(() => keys.bucket('number:1*')).toThrow(RangeError);
    expect(() => keys.parked('')).toThrow(RangeError);
  });
});
