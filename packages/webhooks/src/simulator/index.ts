/**
 * A webhook simulator for tests and local development: signed, realistic
 * payloads for every event, delivery to a router or a local URL, a status loop
 * driven by the fake Graph API, and replay of recorded webhooks.
 *
 * @module simulator
 */
export { SIMULATOR_DEFAULTS } from '../defaults.js';
export { loadRecordedWebhooks } from './replay.js';
export { WebhookSimulator } from './simulator.js';
export type {
  BuildInput,
  DeliveryOptions,
  DeliveryResult,
  DeliveryTarget,
  RecordedWebhook,
  ReplayOptions,
  SimulatorOptions,
  StatusLoop,
  StatusLoopOptions,
  StatusPlan,
  StatusStep,
} from './types.js';
