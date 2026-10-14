import { BusinessScopedUserIdSchema, LIMITS } from '@mynakit/cloud-api';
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
const LONGEST_KEY = `${'k'.repeat(127)}.@+=-_A9`;
/** The longest business-scoped user id: a country code, a period and 128 letters and digits. */
const LONGEST_USER_ID = `US.${'a1'.repeat(64)}`;
/** The longest parent BSUID: `ENT.` after the period. */
const LONGEST_PARENT_USER_ID = `US.ENT.${'b2'.repeat(64)}`;

describe('ids and keys', () => {
  it('accepts ids and keys in their alphabets and lengths only', () => {
    expect(LONGEST_KEY).toHaveLength(135);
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
    expect(defaultRecipientKey({ to: '+1 (555) 000-1234' })).toBe('15550001234');
    expect(defaultRecipientKey({ to: '+15550001234' })).toBe('15550001234');
  });

  it('keys a recipient by its business-scoped user id, whole, by default', () => {
    expect(defaultRecipientKey({ recipient: 'US.abc123' })).toBe('US.abc123');
    expect(defaultRecipientKey({ recipient: 'US.ENT.abc123' })).toBe('US.ENT.abc123');
  });

  it('fits the longest user id and parent BSUID in a key as they are', () => {
    expect(LONGEST_USER_ID).toHaveLength(131);
    expect(LONGEST_PARENT_USER_ID).toHaveLength(135);
    for (const id of [LONGEST_USER_ID, LONGEST_PARENT_USER_ID]) {
      expect(BusinessScopedUserIdSchema.safeParse(id).success, id).toBe(true);
      const key = defaultRecipientKey({ recipient: id });
      expect(key).toBe(id);
      expect(isRecipientKey(key)).toBe(true);
      expect(sendJobId({ campaignId: 'c1', runAttempt: 1, recipientKey: key })).toBe(
        `s|c1|1|${id}`,
      );
    }
  });

  it('never gives a user id the key of a phone number', () => {
    // A phone key is digits only; a user id starts with a country code and a period.
    expect(defaultRecipientKey({ recipient: 'US.15550001234' })).not.toBe(
      defaultRecipientKey({ to: '15550001234' }),
    );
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
    expect(MAX_CALLBACK_DATA_LENGTH).toBe(215);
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

  it('carries a parent BSUID key and reads it back', () => {
    const ref = { campaignId: 'c1', runAttempt: 1, recipientKey: LONGEST_PARENT_USER_ID };
    const data = encodeCallbackData(ref);
    expect(data).toBe(`mc1|c1|1|${LONGEST_PARENT_USER_ID}`);
    expect(parseCallbackData(data)).toEqual(ref);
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
