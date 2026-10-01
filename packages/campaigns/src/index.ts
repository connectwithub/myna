/**
 * Send one approved WhatsApp template to a large audience from any number of
 * application instances: per-recipient jobs on BullMQ and Redis, at most one
 * accepted message per recipient per run, retries driven by Meta's error
 * codes, shared rate limits, pause, resume and cancel, and progress fed by
 * status webhooks. Memory implementations of the store, queue and bucket run
 * the same logic in one process, for tests.
 *
 * @module index
 */
export { audienceFromArray, audienceFromIterable } from './audience.js';
export { DEFAULT_CODE_ACTIONS, DEFAULT_RUNNER_OPTIONS } from './defaults.js';
export { CampaignConflictError, CampaignNotFoundError } from './errors.js';
export { MemoryTokenBucket } from './limits/memory-bucket.js';
export { RedisTokenBucket, type RedisTokenBucketOptions } from './limits/redis-bucket.js';
export { classifyOutcome } from './outcome.js';
export { BullMqCampaignQueue, type BullMqCampaignQueueOptions } from './queue/bullmq.js';
export { MemoryCampaignQueue } from './queue/memory.js';
export type { CampaignJob, CampaignQueue, JobResult, JobSpec } from './queue/queue.js';
export { CampaignRunner } from './runner.js';
export { CampaignInputSchema, CampaignRecipientSchema, StatusUpdateSchema } from './schemas.js';
export { reduceStatus } from './status.js';
export { MemoryCampaignStore } from './store/memory.js';
export { RedisCampaignStore, type RedisCampaignStoreOptions } from './store/redis.js';
export type {
  CampaignStore,
  ClaimResult,
  EnqueueRecipientsResult,
  FinishPassResult,
  RecipientUpdate,
  RunTransition,
  StoreApplyStatusResult,
  UpdateRecipientResult,
} from './store/store.js';
export type {
  ApplyStatusResult,
  Audience,
  Campaign,
  CampaignCounters,
  CampaignErrorEvent,
  CampaignHooks,
  CampaignInput,
  CampaignRecipient,
  CampaignRunnerOptions,
  CampaignTemplate,
  ClassifyOutcomeOptions,
  ClientRef,
  CloseOptions,
  HaltReason,
  ListRecipientsOptions,
  ListRecipientsResult,
  MemoryCampaignStoreOptions,
  MemoryTokenBucketOptions,
  OutcomeDecision,
  PauseReason,
  ProgressEvent,
  RateLimitOptions,
  RecipientOutcomeEvent,
  RecipientRecord,
  RecipientState,
  ReserveInput,
  RunState,
  RunStateChangeEvent,
  RunStatus,
  SendAction,
  SettleInput,
  StatusUpdate,
  TakeResult,
  TokenBucket,
  TokenRequest,
} from './types.js';
