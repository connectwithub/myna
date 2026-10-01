import { startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { describe, expect, it } from 'vitest';
import { WEBHOOK_DEFAULTS } from '../src/index.js';
import { SIMULATOR_DEFAULTS } from '../src/simulator/index.js';

describe('WEBHOOK_DEFAULTS', () => {
  it('caps bodies at 4 MiB, keeps keys a day, waits 3 s and bounds the memory store', () => {
    expect(WEBHOOK_DEFAULTS).toEqual({
      maxBodyBytes: 4_194_304,
      dedupeTtlSeconds: 86_400,
      dispatchBudgetMs: 3_000,
      memoryStoreMaxEntries: 100_000,
    });
  });
});

describe('SIMULATOR_DEFAULTS', () => {
  it('names the same phone number and business account as the fake Graph API', async () => {
    const graph = await startFakeGraphApi();
    try {
      expect(SIMULATOR_DEFAULTS.phoneNumberId).toBe(graph.phoneNumberId);
      expect(SIMULATOR_DEFAULTS.businessAccountId).toBe(graph.businessAccountId);
    } finally {
      await graph.close();
    }
  });

  it('uses digits-only numbers, a profile name and safe delivery defaults', () => {
    expect(SIMULATOR_DEFAULTS).toMatchObject({
      displayPhoneNumber: '15550000000',
      user: '15550001111',
      profileName: 'Test User',
      escapeNonAscii: true,
      allowRemote: false,
    });
    expect(SIMULATOR_DEFAULTS.now()).toBeInstanceOf(Date);
  });
});
