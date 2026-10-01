import { ValidationError } from '@mynakit/cloud-api';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import {
  type CampaignRunnerOptions,
  DEFAULT_RUNNER_OPTIONS,
  MemoryCampaignQueue,
  MemoryCampaignStore,
  MemoryTokenBucket,
} from '../src/index.js';
import {
  JOB_NAMES,
  parseSendJobData,
  resolveRunnerOptions,
  type SendJobData,
  type SendJobDataSchema,
  sendJob,
  sendTemplateInput,
} from '../src/internal/contracts.js';

const data: SendJobData = {
  campaignId: 'c1',
  runAttempt: 1,
  recipientKey: 'r7',
  to: '15550000007',
};

describe('send jobs', () => {
  it('builds a send job with the fixed id and only the fields it has', () => {
    expect(sendJob(data, 5)).toEqual({
      id: 's|c1|1|r7',
      name: JOB_NAMES.send,
      data: { campaignId: 'c1', runAttempt: 1, recipientKey: 'r7', to: '15550000007' },
      attempts: 5,
    });
    const withValues = sendJob({ ...data, body: ['Ada'], header: { type: 'text', text: 'Hi' } }, 1);
    expect(withValues.data).toMatchObject({ body: ['Ada'], header: { type: 'text', text: 'Hi' } });
  });

  it('reads back a send job’s data and refuses anything else', () => {
    expect(parseSendJobData(sendJob(data, 1).data)).toEqual(data);
    expect(parseSendJobData({ ...data, recipientKey: 'a:b' })).toBeUndefined();
    expect(parseSendJobData({ campaignId: 'c1' })).toBeUndefined();
    expect(parseSendJobData(null)).toBeUndefined();
    expectTypeOf<z.output<typeof SendJobDataSchema>>().toMatchTypeOf<SendJobData>();
  });
});

describe('sendTemplateInput', () => {
  const template = {
    name: 'offer',
    language: 'en_US',
    body: ['Myna'],
    header: { type: 'text' as const, text: 'Hi' },
  };

  it('fills in the campaign’s values, replaced field by field by the recipient’s, with callback data', () => {
    expect(sendTemplateInput({ template }, data)).toEqual({
      to: '15550000007',
      name: 'offer',
      language: 'en_US',
      callbackData: 'mc1|c1|1|r7',
      header: { type: 'text', text: 'Hi' },
      body: ['Myna'],
      buttons: undefined,
    });
    expect(sendTemplateInput({ template }, { ...data, body: ['Ada'] })).toMatchObject({
      header: { type: 'text', text: 'Hi' },
      body: ['Ada'],
    });
  });

  it('sends a components template as given, and refuses recipient values for it', () => {
    const components = [{ type: 'body', parameters: [{ type: 'text', text: 'x' }] }];
    const withComponents = { template: { name: 'offer', language: 'en_US', components } };
    expect(sendTemplateInput(withComponents, data)).toEqual({
      to: '15550000007',
      name: 'offer',
      language: 'en_US',
      callbackData: 'mc1|c1|1|r7',
      components,
    });
    expect(() => sendTemplateInput(withComponents, { ...data, body: ['x'] })).toThrow(
      ValidationError,
    );
  });
});

describe('resolveRunnerOptions', () => {
  const parts = {
    store: new MemoryCampaignStore(),
    queue: new MemoryCampaignQueue(),
    bucket: new MemoryTokenBucket(),
    client: { accessToken: 't', phoneNumberId: '1' },
    audience: () => ({ count: () => 0, [Symbol.asyncIterator]: async function* () {} }),
  } as unknown as CampaignRunnerOptions;

  it('applies the defaults', () => {
    const resolved = resolveRunnerOptions(parts);
    const { throughput: _, ...numbers } = DEFAULT_RUNNER_OPTIONS;
    expect(resolved).toMatchObject(numbers);
    expect(resolved).toMatchObject({ rateLimit: {}, actions: {}, hooks: {} });
  });

  it('keeps the options given', () => {
    const resolved = resolveRunnerOptions({
      ...parts,
      concurrency: 2,
      progressIntervalMs: 0,
      rateLimit: { throughput: (id) => (id === '1' ? 1000 : 80) },
      actions: { '131026': 'retry', '100/33': 'fail-recipient' },
    });
    expect(resolved).toMatchObject({
      concurrency: 2,
      progressIntervalMs: 0,
      actions: { '131026': 'retry' },
    });
  });

  it.each([
    ['concurrency', { concurrency: 0 }],
    ['batchSize', { batchSize: 1.5 }],
    ['maxAttempts', { maxAttempts: -1 }],
    ['throughput', { rateLimit: { throughput: 0 } }],
    ['actions code', { actions: { abc: 'retry' } }],
    ['actions value', { actions: { '1': 'explode' } }],
  ])('refuses a bad %s with ValidationError', (_, bad) => {
    expect(() => resolveRunnerOptions({ ...parts, ...(bad as object) })).toThrow(ValidationError);
  });
});
