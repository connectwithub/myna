import type { MetaErrorResponse } from '../schemas/common.js';
import { type Classification, classifyMetaError, type ErrorCategory } from './categories.js';

/** Base class for every error Myna throws. `instanceof MynaError` catches them all. */
export class MynaError extends Error {
  /** Whether repeating the same call later could succeed. */
  readonly retryable: boolean;

  constructor(message: string, options: { retryable: boolean; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.retryable = options.retryable;
  }
}

/**
 * The `error` object of a Graph API error response, as
 * {@link MetaErrorResponseSchema} describes it. Unknown fields are kept.
 *
 * @useDeclaredType
 */
export type MetaErrorBody = MetaErrorResponse['error'];

/** What {@link MetaApiError.from} builds an error from. */
export interface MetaApiErrorInit {
  /** Meta's error code, or {@link NO_META_CODE} when the response carried none. */
  code: number;
  /** Meta's message, or a description of the HTTP failure. */
  message: string;
  /** HTTP status of the response. Absent for errors that arrived by webhook. */
  httpStatus?: number | undefined;
  /** Meta's `error_subcode`. */
  subcode?: number | undefined;
  /** Meta's exception type, e.g. `OAuthException`. */
  type?: string | undefined;
  /** Meta's `error_data.details`. */
  details?: string | undefined;
  /** Meta's `fbtrace_id`. */
  fbtraceId?: string | undefined;
  /** Wait requested by a `Retry-After` header, in ms. */
  retryAfterMs?: number | undefined;
  /** The error object exactly as Meta sent it. */
  body?: MetaErrorBody | undefined;
}

/**
 * An error reported by Meta, either as a Graph API error response or inside a
 * `failed` status webhook. Subclasses exist per {@link ErrorCategory}; use
 * {@link MetaApiError.from} to get the right one.
 */
export class MetaApiError extends MynaError {
  /** The group the code belongs to; the subclass matches it. */
  readonly category: ErrorCategory;
  /** Meta's error code, e.g. `131047`. */
  readonly code: number;
  /** Meta's `error_subcode`, e.g. `33` under code `100`. */
  readonly subcode: number | undefined;
  /** Meta's exception type, e.g. `OAuthException`. */
  readonly type: string | undefined;
  /** HTTP status of the response. Absent for errors that arrived by webhook. */
  readonly httpStatus: number | undefined;
  /** Meta's longer explanation (`error_data.details`), when present. */
  readonly details: string | undefined;
  /** Quote this when contacting Meta support. */
  readonly fbtraceId: string | undefined;
  /** Server-requested wait before retrying, from a `Retry-After` header. */
  readonly retryAfterMs: number | undefined;
  /** The error object exactly as Meta sent it. */
  readonly body: MetaErrorBody | undefined;

  /** Prefer {@link MetaApiError.from}, which picks the subclass for you. */
  constructor(init: MetaApiErrorInit, classification: Classification) {
    super(`${init.message} (Meta error ${init.code}${init.subcode ? `/${init.subcode}` : ''})`, {
      retryable: classification.retryable,
    });
    this.category = classification.category;
    this.code = init.code;
    this.subcode = init.subcode;
    this.type = init.type;
    this.httpStatus = init.httpStatus;
    this.details = init.details;
    this.fbtraceId = init.fbtraceId;
    this.retryAfterMs = init.retryAfterMs;
    this.body = init.body;
  }

  /** Build the subclass that matches the error's category. */
  static from(init: MetaApiErrorInit): MetaApiError {
    const classification = classifyMetaError({
      code: init.code,
      httpStatus: init.httpStatus,
      isTransient:
        typeof init.body?.is_transient === 'boolean' ? init.body.is_transient : undefined,
    });
    const Ctor = ERROR_CLASSES[classification.category];
    return new Ctor(init, classification);
  }
}

/** Token invalid or expired, or the app lacks a permission. */
export class AuthError extends MetaApiError {}
/** Throughput, pair or account rate limit hit. Retryable after a pause. */
export class RateLimitError extends MetaApiError {}
/** Template missing, paused, disabled, or parameters that do not fit it. */
export class TemplateError extends MetaApiError {}
/** This recipient cannot receive this message now. */
export class RecipientError extends MetaApiError {}
/** Meta-side trouble that usually clears on its own. Retryable. */
export class TransientError extends MetaApiError {}
/** Invalid request or an account that cannot send. Not retryable. */
export class PermanentError extends MetaApiError {}

const ERROR_CLASSES: Readonly<
  Record<ErrorCategory, new (init: MetaApiErrorInit, c: Classification) => MetaApiError>
> = {
  auth: AuthError,
  rate_limit: RateLimitError,
  template: TemplateError,
  recipient: RecipientError,
  transient: TransientError,
  permanent: PermanentError,
};

/**
 * No answer from the Graph API: the connection failed or timed out, or an
 * intermediary answered with a non-Meta response (e.g. a gateway error page).
 *
 * `deliveryUnknown` is true when the request was not idempotent (a message send),
 * because Meta may have accepted it before the connection dropped or the gateway
 * gave up. Myna does not retry those automatically; deciding whether a duplicate is
 * acceptable is the caller's call.
 */
export class NetworkError extends MynaError {
  /** The call was not safe to repeat, and Meta may have acted on it before the failure. */
  readonly deliveryUnknown: boolean;
  /** Status of the non-Meta response, when an intermediary answered. Absent when nothing did. */
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    options: { deliveryUnknown: boolean; httpStatus?: number; cause?: unknown },
  ) {
    super(message, { retryable: !options.deliveryUnknown, cause: options.cause });
    this.deliveryUnknown = options.deliveryUnknown;
    this.httpStatus = options.httpStatus;
  }
}

/** One problem found while validating input or a response. */
export interface ValidationIssue {
  /** Where the problem is, e.g. `['interactive', 'action', 'buttons', 3]`. */
  path: ReadonlyArray<PropertyKey>;
  /** What is wrong there. */
  message: string;
}

/** The input failed local validation; nothing was sent to Meta. */
export class ValidationError extends MynaError {
  /** Every problem found, each with its path. */
  readonly issues: ReadonlyArray<ValidationIssue>;

  constructor(message: string, issues: ReadonlyArray<ValidationIssue>) {
    super(message, { retryable: false });
    this.issues = issues;
  }
}

/**
 * Meta answered with success but the body is missing something Myna relies on.
 * Usually means a Graph API version change; the raw body is attached.
 */
export class UnexpectedResponseError extends MynaError {
  /** HTTP status of the response. */
  readonly httpStatus: number;
  /** The body as received. */
  readonly responseBody: unknown;
  /** What did not match the expected shape, when a schema check failed. */
  readonly issues: ReadonlyArray<ValidationIssue>;

  constructor(
    message: string,
    init: { httpStatus: number; responseBody: unknown; issues?: ReadonlyArray<ValidationIssue> },
  ) {
    super(message, { retryable: false });
    this.httpStatus = init.httpStatus;
    this.responseBody = init.responseBody;
    this.issues = init.issues ?? [];
  }
}
