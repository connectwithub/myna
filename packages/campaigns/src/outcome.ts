import {
  classifyMetaError,
  type ErrorCategory,
  MetaApiError,
  NetworkError,
  ValidationError,
} from '@mynakit/cloud-api';
import { CATEGORY_ACTIONS, DEFAULT_CODE_ACTIONS } from './defaults.js';
import type { ClassifyOutcomeOptions, OutcomeDecision, SendAction } from './types.js';

/** The categories whose `fail-recipient` decisions count toward the repeated-failure breaker. */
const BREAKER_CATEGORIES: ReadonlySet<ErrorCategory> = new Set(['template', 'permanent']);

/** The parts of a Meta error that decide the action. */
interface MetaErrorFacts {
  readonly code: number;
  readonly subcode: number | undefined;
  readonly category: ErrorCategory;
  readonly retryAfterMs: number | undefined;
}

/**
 * Decide what to do after a send failed, or after a `failed` status: from a
 * thrown error, or from a webhook error object (`{ code }`).
 *
 * | Error | Action |
 * |---|---|
 * | `MetaApiError`, or a webhook error object | by code, then by category (below) |
 * | `ValidationError` (the values were refused; nothing was sent) | `fail-recipient` |
 * | `NetworkError` with `deliveryUnknown` | `delivery-unknown` |
 * | `NetworkError` without it (the request never reached Meta) | `retry` |
 * | `UnexpectedResponseError`, any other error or value | `delivery-unknown` |
 *
 * A Meta error takes the first action found among `actions['code/subcode']`,
 * {@link DEFAULT_CODE_ACTIONS}`['code/subcode']`, `actions['code']` and
 * {@link DEFAULT_CODE_ACTIONS}`['code']`, and otherwise its category's:
 * `recipient` and `permanent` fail the recipient, `transient` and `rate_limit`
 * retry, `auth` and `template` halt the run. The category is cloud-api's, from
 * the error or, for a webhook error object, from its code.
 *
 * The decision counts toward the repeated-failure breaker (`breaker: true`)
 * only for `fail-recipient` in the `template` or `permanent` category, or from a
 * `ValidationError`; recipient-category failures never count, because a stale
 * list can fail many recipients in a row. `retryAfterMs` is the wait Meta asked
 * for with `Retry-After`, copied from the error; the runner adds its own
 * backoff on top.
 *
 * ```ts
 * classifyOutcome({ code: 132015 }).action; // 'halt-run'
 * classifyOutcome(error, { actions: { 131026: 'retry' } });
 * ```
 */
export function classifyOutcome(
  error: unknown,
  options: ClassifyOutcomeOptions = {},
): OutcomeDecision {
  if (error instanceof ValidationError) return { action: 'fail-recipient', breaker: true };
  const meta = metaErrorFacts(error);
  if (meta === undefined) {
    if (error instanceof NetworkError && !error.deliveryUnknown) {
      return { action: 'retry', breaker: false };
    }
    return { action: 'delivery-unknown', breaker: false };
  }
  const action = actionFor(meta, options.actions);
  return {
    action,
    code: meta.code,
    ...(meta.subcode === undefined ? {} : { subcode: meta.subcode }),
    category: meta.category,
    ...(meta.retryAfterMs === undefined ? {} : { retryAfterMs: meta.retryAfterMs }),
    breaker: action === 'fail-recipient' && BREAKER_CATEGORIES.has(meta.category),
  };
}

/** The action for a Meta error: the most specific key first, the caller's before the default. */
function actionFor(
  meta: MetaErrorFacts,
  actions: Readonly<Record<string, SendAction>> | undefined,
): SendAction {
  const keys = meta.subcode === undefined ? [] : [`${meta.code}/${meta.subcode}`];
  keys.push(String(meta.code));
  for (const key of keys) {
    const action = ownAction(actions, key) ?? ownAction(DEFAULT_CODE_ACTIONS, key);
    if (action !== undefined) return action;
  }
  return CATEGORY_ACTIONS[meta.category];
}

function ownAction(
  table: Readonly<Record<string, SendAction>> | undefined,
  key: string,
): SendAction | undefined {
  return table !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** The code, subcode, category and `Retry-After` of a Meta error, or `undefined` for anything else. */
function metaErrorFacts(error: unknown): MetaErrorFacts | undefined {
  if (error instanceof MetaApiError) {
    const retryAfterMs = error.retryAfterMs;
    return {
      code: error.code,
      subcode: error.subcode,
      category: error.category,
      retryAfterMs:
        retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
          ? retryAfterMs
          : undefined,
    };
  }
  if (error instanceof Error || typeof error !== 'object' || error === null) return undefined;
  const { code, error_subcode: subcode } = error as { code?: unknown; error_subcode?: unknown };
  if (typeof code !== 'number' || !Number.isInteger(code)) return undefined;
  return {
    code,
    subcode: typeof subcode === 'number' && Number.isInteger(subcode) ? subcode : undefined,
    category: classifyMetaError({ code }).category,
    retryAfterMs: undefined,
  };
}
