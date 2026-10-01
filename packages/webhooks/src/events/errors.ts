import { classifyMetaError, type WebhookError } from '@mynakit/cloud-api';
import type { ClassifiedWebhookError } from './types.js';

/**
 * A webhook error with Meta's fields and the category and `retryable` flag that
 * `classifyMetaError({ code })` gives its code. Only the code is classified, so
 * an unlisted code is `permanent`, the safe default. Meta's `error_data.details`
 * is `details`, and the error exactly as received is `raw`.
 *
 * @param error An error from a `failed` status, an `unsupported` message or
 * `value.errors`.
 */
export function classifyWebhookError(error: WebhookError): ClassifiedWebhookError {
  const { category, retryable } = classifyMetaError({ code: error.code });
  return {
    code: error.code,
    title: error.title,
    message: error.message,
    details: error.error_data?.details,
    category,
    retryable,
    raw: error,
  };
}
