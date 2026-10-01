import type { ValidationIssue } from '@mynakit/cloud-api';
import type { DedupeStore } from '../dedupe/store.js';
import type { WebhookEvent } from '../events/types.js';

/**
 * How handlers run after the signature check and the claims:
 *
 * - `await`: `handle()` waits for the handlers, up to `dispatchBudgetMs`, and
 *   then answers. Work stays inside the request, which serverless runtimes need.
 * - `background`: `handle()` answers first, then the handlers run.
 */
export type DispatchMode = 'await' | 'background';

/**
 * Where a reported problem happened:
 *
 * - `signature`: the signature check failed (the request got 401)
 * - `parse`: the body was not UTF-8 JSON, or an item failed its schema
 * - `dedupe`: the dedupe store failed
 * - `handler`: a handler threw or rejected
 * - `timeout`: a handler was still running when the dispatch budget ran out
 * - `adapter`: an adapter could not read the request, e.g. a body already parsed by a framework
 * - `internal`: anything else
 */
export type ErrorPhase =
  | 'signature'
  | 'parse'
  | 'dedupe'
  | 'handler'
  | 'timeout'
  | 'adapter'
  | 'internal';

/** What `onError` is told about a problem. It never holds the body, the signature or a secret. */
export interface WebhookErrorContext {
  /** Where the problem happened. */
  readonly phase: ErrorPhase;
  /** The event being dispatched, for `dedupe`, `handler` and `timeout` problems. */
  readonly event?: WebhookEvent | undefined;
  /** The items that could not be read, for `parse` problems. */
  readonly issues?: ReadonlyArray<ValidationIssue> | undefined;
}

/** What a handler gets besides its event. */
export interface HandlerContext {
  /**
   * Aborted when the dispatch budget runs out while this handler call is
   * running. The call is then reported once, as a timeout; whatever it rejects
   * with afterwards is ignored.
   */
  readonly signal: AbortSignal;
}

/**
 * A function `on()` registers. It may return a promise; the router awaits it
 * before the next handler runs. What it returns is otherwise ignored.
 */
export type WebhookHandler<E extends WebhookEvent = WebhookEvent> = (
  event: E,
  context: HandlerContext,
) => unknown;

/** Options of `WebhookRouter`. Only the app secret and the verify token are required. */
export interface WebhookRouterOptions {
  /** The app secret Meta signs webhooks with, or two of them while rotating. */
  appSecret: string | ReadonlyArray<string>;
  /** The verify token set in the app's webhook configuration, checked by the handshake. */
  verifyToken: string;
  /**
   * Where event keys are claimed: a {@link DedupeStore}, or `false` to dispatch
   * every event on every delivery. Default: a new in-memory store.
   */
  dedupe?: DedupeStore | false | undefined;
  /** How long a claimed key blocks redeliveries, in seconds. Default 86 400 (24 hours). */
  dedupeTtlSeconds?: number | undefined;
  /**
   * What a store failure does: `open` (default) dispatches the events and
   * reports the failure; `closed` releases this request's claims and answers 503
   * so Meta redelivers.
   */
  dedupeFailure?: 'open' | 'closed' | undefined;
  /** `await` (default) or `background`; see {@link DispatchMode}. */
  dispatch?: DispatchMode | undefined;
  /** How long `handle()` waits for handlers in `await` mode, in milliseconds. Default 3 000. */
  dispatchBudgetMs?: number | undefined;
  /** Largest body accepted, in bytes; a larger one gets 413. Default 4 194 304 (4 MiB). */
  maxBodyBytes?: number | undefined;
  /**
   * Told about every problem after the response is decided: signature failures,
   * unreadable bodies and items, store failures, handler errors and timeouts.
   * Errors it throws are ignored. Default: one line to `console.error` with the
   * phase, the event name and the error message; never the event's key (a
   * `user.preference` key holds the user's phone number) or its content.
   */
  onError?: ((error: unknown, context: WebhookErrorContext) => void | Promise<void>) | undefined;
}

/**
 * A request as the router sees it, independent of any framework. The adapters
 * build it from a Node or fetch request.
 */
export interface WebhookRequest {
  /** The HTTP method, e.g. `POST`. */
  method: string;
  /** The request URL or path with its query string. The query is read from it when `query` is absent. */
  url?: string | undefined;
  /** The parsed query string. */
  query?:
    | URLSearchParams
    | Readonly<Record<string, string | ReadonlyArray<string> | undefined>>
    | undefined;
  /** The headers: a fetch `Headers` or a Node header record. Names are matched case-insensitively. */
  headers: Headers | Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
  /** The body exactly as received, before any decoding. Required for a POST. */
  rawBody?: Uint8Array | undefined;
}

/** The router's answer, for an adapter to write out. */
export interface WebhookResponse {
  /** The HTTP status. */
  status: number;
  /** Response headers, lower-case names. */
  headers: Readonly<Record<string, string>>;
  /** The body: the challenge for a handshake, otherwise empty or a short reason. */
  body: string;
}

/** What `dispatch()` reports for one payload. */
export interface DispatchResult {
  /** How many events the payload held. */
  readonly events: number;
  /** How many of them reached the handlers. */
  readonly dispatched: number;
  /** How many were dropped because their key had already been claimed. */
  readonly duplicates: number;
  /** How many handler calls threw or rejected. */
  readonly handlerErrors: number;
  /** The items of the payload that could not be read. */
  readonly issues: ReadonlyArray<ValidationIssue>;
}
