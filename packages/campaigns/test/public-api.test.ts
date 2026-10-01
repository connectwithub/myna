import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as Campaigns from '../src/index.js';

// The published surface. Adding or removing an export is a deliberate change:
// update these lists in the same commit, with a changeset.

const RUNTIME_EXPORTS = [
  'BullMqCampaignQueue',
  'CampaignConflictError',
  'CampaignInputSchema',
  'CampaignNotFoundError',
  'CampaignRecipientSchema',
  'CampaignRunner',
  'DEFAULT_CODE_ACTIONS',
  'DEFAULT_RUNNER_OPTIONS',
  'MemoryCampaignQueue',
  'MemoryCampaignStore',
  'MemoryTokenBucket',
  'RedisCampaignStore',
  'RedisTokenBucket',
  'StatusUpdateSchema',
  'audienceFromArray',
  'audienceFromIterable',
  'classifyOutcome',
  'reduceStatus',
];

/**
 * Type-only exports. TypeScript cannot list a module's types at runtime, so
 * these are checked by `pnpm typecheck`: each name below must resolve.
 */
type TypeExports = [
  // Runner
  Campaigns.CampaignRunnerOptions,
  Campaigns.RateLimitOptions,
  Campaigns.CampaignHooks,
  Campaigns.ClientRef,
  Campaigns.CloseOptions,
  // Campaigns and runs
  Campaigns.CampaignInput,
  Campaigns.CampaignTemplate,
  Campaigns.CampaignRecipient,
  Campaigns.Audience,
  Campaigns.Campaign,
  Campaigns.RunState,
  Campaigns.RunStatus,
  Campaigns.PauseReason,
  Campaigns.HaltReason,
  Campaigns.CampaignCounters,
  // Recipients and statuses
  Campaigns.RecipientState,
  Campaigns.RecipientRecord,
  Campaigns.ListRecipientsOptions,
  Campaigns.StatusUpdate,
  Campaigns.ApplyStatusResult,
  // Outcomes
  Campaigns.SendAction,
  Campaigns.OutcomeDecision,
  Campaigns.ClassifyOutcomeOptions,
  // Events
  Campaigns.ProgressEvent,
  Campaigns.RecipientOutcomeEvent,
  Campaigns.RunStateChangeEvent,
  Campaigns.ReserveInput,
  Campaigns.SettleInput,
  Campaigns.CampaignErrorEvent,
  // Extension points
  Campaigns.CampaignStore,
  Campaigns.RunTransition,
  Campaigns.RecipientUpdate,
  Campaigns.ClaimResult,
  Campaigns.CampaignQueue,
  Campaigns.CampaignJob,
  Campaigns.JobSpec,
  Campaigns.JobResult,
  Campaigns.TokenBucket,
  Campaigns.TokenRequest,
  Campaigns.TakeResult,
  // Implementation options
  Campaigns.MemoryCampaignStoreOptions,
  Campaigns.RedisCampaignStoreOptions,
  Campaigns.BullMqCampaignQueueOptions,
  Campaigns.MemoryTokenBucketOptions,
  Campaigns.RedisTokenBucketOptions,
];

describe('public API', () => {
  it('@mynakit/campaigns exports exactly the listed runtime names', async () => {
    const names = Object.keys(await import('../src/index.js')).sort();
    expect(names).toEqual([...RUNTIME_EXPORTS].sort());
  });

  it('keeps the runtime list sorted, so a diff shows what changed', () => {
    expect(RUNTIME_EXPORTS).toEqual([...RUNTIME_EXPORTS].sort());
  });

  it('lists 18 runtime and 45 type-only exports', () => {
    expect(RUNTIME_EXPORTS).toHaveLength(18);
    expectTypeOf<TypeExports['length']>().toEqualTypeOf<45>();
  });

  it('exports the listed types', () => {
    expectTypeOf<TypeExports>().toBeArray();
  });

  it('resolves @mynakit/cloud-api to the same module the package uses', async () => {
    const fromPackage = await import('@mynakit/cloud-api');
    const fromSource = await import('../../cloud-api/src/index.js');
    expect(fromPackage.MynaError).toBe(fromSource.MynaError);
  });
});
