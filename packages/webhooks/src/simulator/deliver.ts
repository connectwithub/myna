import type { WebhookRequest } from '../router/types.js';
import type { DeliveryTarget } from './types.js';

/**
 * Deliver a signed request to a router in this process, or POST it to a URL
 * (loopback hosts only unless `allowRemote`).
 */
export function deliverRequest(
  _target: DeliveryTarget,
  _request: WebhookRequest,
  _options: { readonly allowRemote: boolean },
): Promise<{ status: number; body: string }> {
  throw new Error('not implemented');
}
