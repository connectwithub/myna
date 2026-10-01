import { notImplemented } from './internal/not-implemented.js';
import type { ClassifyOutcomeOptions, OutcomeDecision } from './types.js';

/**
 * Decide what to do after a send failed, or after a `failed` status: from a
 * thrown error, or from a webhook error object (`{ code }`). Meta errors map by
 * code (`actions`, then {@link DEFAULT_CODE_ACTIONS}), then by category;
 * `NetworkError` with `deliveryUnknown`, `UnexpectedResponseError` and errors
 * that are not Myna's give `delivery-unknown`; `ValidationError` gives
 * `fail-recipient`.
 */
export function classifyOutcome(error: unknown, options?: ClassifyOutcomeOptions): OutcomeDecision {
  void error;
  void options;
  return notImplemented('classifyOutcome');
}
