import { afterEach, describe, expect, it } from 'vitest';
import {
  CampaignInputSchema,
  CampaignRecipientSchema,
  CampaignRunner,
  MemoryCampaignQueue,
  MemoryCampaignStore,
  MemoryTokenBucket,
} from '../../src/index.js';
import { type Harness, recipient, recipients, startHarness } from './harness.js';

describe('recipient builders', () => {
  it('numbers recipient i as 1555000 and i in four digits, keyed r{i}', () => {
    expect(recipient(7)).toEqual({ to: '15550000007', key: 'r7' });
    expect(recipient(1234)).toEqual({ to: '15550001234', key: 'r1234' });
    expect(recipients(3, 98)).toEqual([recipient(98), recipient(99), recipient(100)]);
    for (const r of recipients(5)) expect(CampaignRecipientSchema.safeParse(r).success).toBe(true);
  });
});

describe('startHarness', () => {
  let harness: Harness;
  afterEach(() => harness.close());

  it('wires a fake Graph API and the memory implementations', async () => {
    harness = await startHarness();
    expect(harness.store).toBeInstanceOf(MemoryCampaignStore);
    expect(harness.queue).toBeInstanceOf(MemoryCampaignQueue);
    expect(harness.bucket).toBeInstanceOf(MemoryTokenBucket);
    expect(harness.client).toMatchObject({ baseUrl: harness.graph.baseUrl, retry: false });
    expect(harness.createRunner()).toBeInstanceOf(CampaignRunner);
  });

  it('builds valid campaign inputs on the fake’s number', async () => {
    harness = await startHarness();
    const input = harness.campaign('c1', { tenantId: 'acme' });
    expect(CampaignInputSchema.parse(input)).toMatchObject({
      id: 'c1',
      phoneNumberId: harness.graph.phoneNumberId,
      tenantId: 'acme',
      audience: { list: 'c1' },
    });
  });

  it('keeps an audience per campaign', async () => {
    harness = await startHarness();
    expect(harness.audienceOf('c1')).toEqual([]);
    harness.setAudience('c1', recipients(2));
    expect(harness.audienceOf('c1')).toEqual(recipients(2));
    expect(harness.audienceOf('c2')).toEqual([]);
  });

  it('closes the fake when it closes', async () => {
    harness = await startHarness();
    const { baseUrl } = harness.graph;
    await harness.close();
    await expect(fetch(`${baseUrl}/v25.0/1`)).rejects.toThrow();
    harness = await startHarness();
  });
});
