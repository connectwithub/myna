import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as Webhooks from '../src/index.js';
import { WEBHOOK_EVENT_NAMES } from '../src/index.js';
import type * as Simulator from '../src/simulator/index.js';

// The published surface of both entry points. Adding or removing an export is a
// deliberate change: update these lists in the same commit, with a changeset.

const RUNTIME_EXPORTS = [
  'MemoryDedupeStore',
  'WEBHOOK_DEFAULTS',
  'WEBHOOK_EVENT_NAMES',
  'WebhookRouter',
  'WebhookSignatureError',
  'computeSignature',
  'identifyUser',
  'isTerminalStatus',
  'nextStatus',
  'sendTargetOf',
  'toFetchHandler',
  'toNodeListener',
  'toWebhookEvents',
  'verifySignature',
];

const SIMULATOR_RUNTIME_EXPORTS = [
  'SIMULATOR_DEFAULTS',
  'WebhookSimulator',
  'loadRecordedWebhooks',
];

/** Helpers the modules share internally, which neither entry point publishes. */
const INTERNAL_NAMES = [
  'BUILDERS',
  'answerHandshake',
  'constantTimeEqual',
  'contactFor',
  'identityChangeOf',
  'refusal',
  'reportAdapterError',
  'textHeaders',
  'userOf',
];

/**
 * Type-only exports. TypeScript cannot list a module's types at runtime, so
 * these are checked by `pnpm typecheck`: each name below must resolve.
 */
type TypeExports = [
  Webhooks.AccountUpdateEvent,
  Webhooks.ClassifiedWebhookError,
  Webhooks.DedupeStore,
  Webhooks.DispatchMode,
  Webhooks.DispatchResult,
  Webhooks.ErrorPhase,
  Webhooks.EventBase,
  Webhooks.EventFor<'*'>,
  Webhooks.EventGroup,
  Webhooks.EventSelector,
  Webhooks.HandlerContext,
  Webhooks.IdentityChange,
  Webhooks.MemoryDedupeStoreOptions,
  Webhooks.MessageEvent,
  Webhooks.MessageEventKind,
  Webhooks.PhoneNumberNameEvent,
  Webhooks.PhoneNumberQualityEvent,
  Webhooks.PhoneNumberUsernameEvent,
  Webhooks.PlatformErrorEvent,
  Webhooks.SignatureCheck,
  Webhooks.SignatureFailureReason,
  Webhooks.StatusEvent,
  Webhooks.StatusEventKind,
  Webhooks.TemplateCategoryEvent,
  Webhooks.TemplateQualityEvent,
  Webhooks.TemplateStatusEvent,
  Webhooks.UnknownChangeEvent,
  Webhooks.UserIdentity,
  Webhooks.UserPreferenceEvent,
  Webhooks.WebhookErrorContext,
  Webhooks.WebhookEvent,
  Webhooks.WebhookEventName,
  Webhooks.WebhookEventsResult,
  Webhooks.WebhookHandler,
  Webhooks.WebhookRequest,
  Webhooks.WebhookResponse,
  Webhooks.WebhookRouterOptions,
];

/** Type-only exports of `@mynakit/webhooks/simulator`, checked the same way. */
type SimulatorTypeExports = [
  Simulator.BuildInput,
  Simulator.DeliveryOptions,
  Simulator.DeliveryResult,
  Simulator.DeliveryTarget,
  Simulator.RecordedWebhook,
  Simulator.ReplayOptions,
  Simulator.SimulatorOptions,
  Simulator.StatusLoop,
  Simulator.StatusLoopOptions,
  Simulator.StatusPlan,
  Simulator.StatusStep,
];

describe('public API', () => {
  it('@mynakit/webhooks exports exactly the listed runtime names', async () => {
    const names = Object.keys(await import('../src/index.js')).sort();
    expect(names).toEqual([...RUNTIME_EXPORTS].sort());
  });

  it('@mynakit/webhooks/simulator exports exactly the listed runtime names', async () => {
    const names = Object.keys(await import('../src/simulator/index.js')).sort();
    expect(names).toEqual([...SIMULATOR_RUNTIME_EXPORTS].sort());
  });

  it('keeps the runtime lists sorted, so a diff shows what changed', () => {
    expect(RUNTIME_EXPORTS).toEqual([...RUNTIME_EXPORTS].sort());
    expect(SIMULATOR_RUNTIME_EXPORTS).toEqual([...SIMULATOR_RUNTIME_EXPORTS].sort());
  });

  it('publishes none of the internal helpers', async () => {
    const published = [
      ...Object.keys(await import('../src/index.js')),
      ...Object.keys(await import('../src/simulator/index.js')),
    ];
    for (const name of INTERNAL_NAMES) expect(published).not.toContain(name);
  });

  it('names every event, 36 of them', () => {
    expect(WEBHOOK_EVENT_NAMES).toHaveLength(36);
    expect(new Set(WEBHOOK_EVENT_NAMES).size).toBe(36);
  });

  it('exports the listed types', () => {
    expectTypeOf<TypeExports>().toBeArray();
    expectTypeOf<TypeExports['length']>().toEqualTypeOf<37>();
    expectTypeOf<SimulatorTypeExports>().toBeArray();
    expectTypeOf<SimulatorTypeExports['length']>().toEqualTypeOf<11>();
  });
});
