import type { WebhookError } from '@mynakit/cloud-api';
import type { ClassifiedWebhookError } from './types.js';

/**
 * A webhook error with Meta's fields and the category and `retryable` flag that
 * `classifyMetaError({ code })` gives its code.
 */
export function classifyWebhookError(_error: WebhookError): ClassifiedWebhookError {
  throw new Error('not implemented');
}
