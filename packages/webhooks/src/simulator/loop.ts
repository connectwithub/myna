import type { FakeGraphApi } from '@mynakit/cloud-api/testing';
import type { WebhookSimulator } from './simulator.js';
import type { DeliveryTarget, StatusLoop, StatusLoopOptions } from './types.js';

/** The status loop behind `WebhookSimulator.loop()`. */
export function createStatusLoop(
  _simulator: WebhookSimulator,
  _graph: Pick<FakeGraphApi, 'accepted' | 'templates'>,
  _target: DeliveryTarget,
  _options: StatusLoopOptions,
): StatusLoop {
  throw new Error('not implemented');
}
