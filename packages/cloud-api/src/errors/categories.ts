/**
 * How Myna groups Meta error codes. The category decides what a caller should
 * do next; the original code is always kept on the error for anything finer.
 *
 * - `auth`       credentials or permissions are wrong. Fix configuration; never retry.
 * - `rate_limit` too much traffic for the app, account, number or recipient. Retry later.
 * - `template`   the template is missing, paused, disabled or the parameters do not fit it.
 * - `recipient`  this recipient cannot get this message now (window closed, not on WhatsApp, opted out).
 * - `transient`  Meta-side or network trouble that usually clears by itself. Retry with backoff.
 * - `permanent`  the request itself is invalid or the account cannot send. Retrying will not help.
 */
export type ErrorCategory =
  | 'auth'
  | 'rate_limit'
  | 'template'
  | 'recipient'
  | 'transient'
  | 'permanent';

/** What {@link classifyMetaError} decides about a Meta error. */
export interface Classification {
  /** The group the error belongs to, which decides what to do next. */
  readonly category: ErrorCategory;
  /** Whether repeating the same call later could succeed. */
  readonly retryable: boolean;
}

const RETRYABLE: Readonly<Record<ErrorCategory, boolean>> = {
  auth: false,
  rate_limit: true,
  template: false,
  recipient: false,
  transient: true,
  permanent: false,
};

/**
 * Codes from Meta's public "Cloud API error codes" and "Graph API error handling"
 * pages. Codes that are not listed fall back to the HTTP status (see
 * {@link classifyMetaError}).
 */
const CODE_CATEGORIES: ReadonlyMap<number, ErrorCategory> = new Map<number, ErrorCategory>([
  // Authorization and permissions
  [0, 'auth'], // auth exception
  [3, 'auth'], // app lacks the capability for this call
  [10, 'auth'], // permission denied
  [190, 'auth'], // access token invalid or expired
  [131005, 'auth'], // access denied

  // Throughput and rate limits
  [4, 'rate_limit'], // app-level call limit
  [80007, 'rate_limit'], // business account rate limit
  [130429, 'rate_limit'], // phone number throughput exceeded
  [131048, 'rate_limit'], // spam rate limit: number restricted after quality signals
  [131056, 'rate_limit'], // too many messages to the same recipient in a short time
  [133016, 'rate_limit'], // too many registration attempts

  // Templates
  [132000, 'template'], // parameter count does not match the template
  [132001, 'template'], // template does not exist in this language
  [132005, 'template'], // hydrated text too long
  [132007, 'template'], // content violates formatting policy
  [132012, 'template'], // parameter format does not match
  [132015, 'template'], // template paused for low quality
  [132016, 'template'], // template disabled after repeated pauses
  [132068, 'template'], // flow in the template is blocked
  [132069, 'template'], // flow in the template is throttled

  // Recipient-specific
  [131021, 'recipient'], // sender and recipient are the same number
  [131026, 'recipient'], // undeliverable (not on WhatsApp, old app, or blocked)
  [131030, 'recipient'], // test number: recipient not in the allowed list
  [131047, 'recipient'], // more than 24 hours since the user last replied
  [131049, 'recipient'], // Meta withheld a marketing message to protect engagement
  [131050, 'recipient'], // user stopped marketing messages from this business
  [131051, 'recipient'], // message type not supported for this recipient
  [131062, 'recipient'], // authentication template sent to a business-scoped user id
  [130472, 'recipient'], // recipient is in a Meta experiment group
  [130497, 'recipient'], // business cannot message users in this country

  // Meta-side, usually temporary
  [1, 'transient'], // unknown API error
  [2, 'transient'], // service temporarily unavailable
  [131000, 'transient'], // something went wrong
  [131016, 'transient'], // service overloaded
  [131057, 'transient'], // business account in maintenance mode
  [133004, 'transient'], // server temporarily unavailable

  // Request or account problems that retrying will not fix
  [33, 'permanent'], // object does not exist or wrong id type
  [100, 'permanent'], // invalid parameter
  [368, 'permanent'], // temporarily blocked for policy violations
  [131008, 'permanent'], // required parameter missing
  [131009, 'permanent'], // parameter value invalid
  [131031, 'permanent'], // business account locked
  [131037, 'permanent'], // display name not approved
  [131042, 'permanent'], // payment or eligibility problem on the business account
  [131045, 'permanent'], // phone number registration or certificate problem
  [131052, 'permanent'], // could not download media sent by the user
  [131053, 'permanent'], // could not upload the media in the message
  [133010, 'permanent'], // phone number not registered with Cloud API
]);

/**
 * Rate limits that last hours, not seconds. Retrying inside one call only adds
 * load and, for 131048, further damages the number's quality rating.
 */
const LONG_RATE_LIMITS: ReadonlySet<number> = new Set([131048, 133016]);

/** True when Meta's table names this code explicitly. */
export function isKnownMetaErrorCode(code: number): boolean {
  return CODE_CATEGORIES.has(code);
}

/**
 * Classify a Meta error. Works for synchronous API errors and for the `errors`
 * array on a `failed` status webhook, which carry the same codes.
 *
 * Unknown codes fall back to the HTTP status when there is one, then to Meta's
 * `is_transient` hint, then to `permanent` — refusing to retry is the safe default.
 */
export function classifyMetaError(input: {
  code: number;
  httpStatus?: number | undefined;
  isTransient?: boolean | undefined;
}): Classification {
  const known = CODE_CATEGORIES.get(input.code);
  const category = known ?? fromHttpStatus(input.httpStatus, input.isTransient);
  const retryable = RETRYABLE[category] && !LONG_RATE_LIMITS.has(input.code);
  return { category, retryable };
}

function fromHttpStatus(
  status: number | undefined,
  isTransient: boolean | undefined,
): ErrorCategory {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status !== undefined && status >= 500) return 'transient';
  if (isTransient === true) return 'transient';
  return 'permanent';
}

/** One code in Myna's table of Meta error codes, as {@link META_ERROR_CODES} lists it. */
export interface MetaErrorCodeInfo {
  /** Meta's error code, e.g. `131030`. */
  readonly code: number;
  /** The category {@link classifyMetaError} puts the code in. */
  readonly category: ErrorCategory;
  /** Whether {@link classifyMetaError} calls an error with this code retryable. */
  readonly retryable: boolean;
}

/**
 * Every code Myna's table names, in ascending order, with the category and the
 * retry advice {@link classifyMetaError} gives it. It is built from the same
 * table the classifier reads, so the two cannot disagree; codes that are not
 * listed are classified from the HTTP status instead.
 *
 * ```ts
 * const recipientCodes = META_ERROR_CODES.filter((entry) => entry.category === 'recipient');
 * ```
 */
export const META_ERROR_CODES: ReadonlyArray<MetaErrorCodeInfo> = Object.freeze(
  [...CODE_CATEGORIES.keys()]
    .sort((a, b) => a - b)
    .map((code): MetaErrorCodeInfo => Object.freeze({ code, ...classifyMetaError({ code }) })),
);
