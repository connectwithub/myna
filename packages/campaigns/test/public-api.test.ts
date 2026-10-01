import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as Campaigns from '../src/index.js';
import * as runtime from '../src/index.js';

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
  Campaigns.EnqueueRecipientsResult,
  Campaigns.FinishPassResult,
  Campaigns.UpdateRecipientResult,
  Campaigns.StoreApplyStatusResult,
  Campaigns.ListRecipientsResult,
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

  it('lists 18 runtime and 50 type-only exports', () => {
    expect(RUNTIME_EXPORTS).toHaveLength(18);
    expectTypeOf<TypeExports['length']>().toEqualTypeOf<50>();
  });

  it('gives each class exactly its listed public methods', () => {
    const store = [
      'activeCampaigns',
      'applyStatus',
      'claimRecipient',
      'createCampaign',
      'dueScheduled',
      'enqueueRecipients',
      'finishPass',
      'getCampaign',
      'getCounters',
      'listRecipients',
      'purge',
      'staleClaims',
      'transitionRun',
      'updateRecipient',
    ];
    const queue = ['add', 'close', 'every', 'process'];
    const bucket = ['block', 'take'];
    const expected: Record<string, ReadonlyArray<string>> = {
      CampaignRunner: [
        'applyStatus',
        'cancel',
        'close',
        'create',
        'get',
        'pause',
        'purge',
        'recipients',
        'resume',
        'run',
        'start',
      ],
      MemoryCampaignStore: store,
      // A Redis-backed class closes the connection it opened itself.
      RedisCampaignStore: [...store, 'close'],
      MemoryCampaignQueue: [...queue, 'idle', 'stall'],
      BullMqCampaignQueue: queue,
      MemoryTokenBucket: bucket,
      RedisTokenBucket: [...bucket, 'close'],
    };
    for (const [name, methods] of Object.entries(expected)) {
      const prototype = (runtime as unknown as Record<string, { prototype: object }>)[name]
        ?.prototype as object;
      const own = Object.getOwnPropertyNames(prototype).filter((n) => n !== 'constructor');
      expect(own.sort(), name).toEqual([...methods].sort());
    }
  });

  it('reports a degraded bucket in progress events', () => {
    expectTypeOf<Campaigns.ProgressEvent['degraded']>().toEqualTypeOf<boolean>();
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
