import type { WebhookPayload } from '@mynakit/cloud-api';
import type { FakeGraphApi } from '@mynakit/cloud-api/testing';
import type { WebhookEventName } from '../events/types.js';
import type { WebhookRequest } from '../router/types.js';
import type {
  BuildInput,
  DeliveryOptions,
  DeliveryResult,
  DeliveryTarget,
  RecordedWebhook,
  ReplayOptions,
  SimulatorOptions,
  StatusLoop,
  StatusLoopOptions,
} from './types.js';

/**
 * Builds signed, realistic webhook payloads for every event, delivers them to a
 * router or a local URL, turns sends to the fake Graph API into status webhooks,
 * and replays recorded webhooks. It is deterministic: ids come from a counter
 * and time from `now()`.
 */
export class WebhookSimulator {
  constructor(_options: SimulatorOptions) {
    throw new Error('not implemented');
  }

  /** A payload holding one event of `name`, with realistic defaults that `input` overrides. */
  build<N extends WebhookEventName>(_name: N, _input?: BuildInput[N]): WebhookPayload {
    throw new Error('not implemented');
  }

  /** One payload holding the entries of all `payloads`, in order. */
  batch(_payloads: ReadonlyArray<WebhookPayload>): WebhookPayload {
    throw new Error('not implemented');
  }

  /** The `X-Hub-Signature-256` value for `body` under the simulator's app secret. */
  sign(_body: Uint8Array | string): string {
    throw new Error('not implemented');
  }

  /** A signed POST of `payload`, ready for `WebhookRouter.handle()`. */
  request(_payload: WebhookPayload, _options?: DeliveryOptions): WebhookRequest {
    throw new Error('not implemented');
  }

  /** Sign `payload` and deliver it to a router in this process, or POST it to a URL. */
  deliver(
    _target: DeliveryTarget,
    _payload: WebhookPayload,
    _options?: DeliveryOptions,
  ): Promise<DeliveryResult> {
    throw new Error('not implemented');
  }

  /**
   * Watch the sends a fake Graph API accepts and deliver each one's statuses to
   * `target`: `sent`, `delivered` and `read` by default.
   */
  loop(
    _graph: Pick<FakeGraphApi, 'accepted' | 'templates'>,
    _target: DeliveryTarget,
    _options?: StatusLoopOptions,
  ): StatusLoop {
    throw new Error('not implemented');
  }

  /**
   * Re-sign and deliver recorded webhooks, from a file, a directory (in file
   * name order) or an array, back to back or with their recorded gaps.
   */
  replay(
    _target: DeliveryTarget,
    _source: string | ReadonlyArray<RecordedWebhook>,
    _options?: ReplayOptions,
  ): Promise<DeliveryResult[]> {
    throw new Error('not implemented');
  }
}
