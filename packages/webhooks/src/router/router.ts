import { MynaError, ValidationError, type ValidationIssue } from '@mynakit/cloud-api';
import { MemoryDedupeStore } from '../dedupe/memory.js';
import type { DedupeStore } from '../dedupe/store.js';
import { WEBHOOK_DEFAULTS } from '../defaults.js';
import { EVENT_GROUPS, groupOf, isWebhookEventName } from '../events/names.js';
import { toWebhookEvents } from '../events/split.js';
import type {
  EventFor,
  EventSelector,
  WebhookEvent,
  WebhookEventsResult,
} from '../events/types.js';
import { verifySignature } from '../signature.js';
import { WebhookSignatureError } from './errors.js';
import { answerHandshake, textHeaders } from './handshake.js';
import type {
  DispatchResult,
  WebhookErrorContext,
  WebhookHandler,
  WebhookRequest,
  WebhookResponse,
  WebhookRouterOptions,
} from './types.js';

const SIGNATURE_HEADER = 'x-hub-signature-256';

/** The longest delay `setTimeout` honours; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** The short reason sent with each refusal. */
const REASONS = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  405: 'Method Not Allowed',
  413: 'Payload Too Large',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
} as const;

/** A status the router or an adapter refuses a request with. */
export type RefusalStatus = keyof typeof REASONS;

/** A refusal: the status, its short reason as plain text, and nothing else. */
export function refusal(status: RefusalStatus): WebhookResponse {
  return { status, headers: textHeaders(), body: REASONS[status] };
}

/** The answer to every POST with a valid signature, whatever happens next. */
function accepted(): WebhookResponse {
  return { status: 200, headers: {}, body: '' };
}

/** Marks a body that could not be decoded or parsed; the problem is already reported. */
const UNREADABLE: unique symbol = Symbol('unreadable');

const UTF8 = new TextDecoder('utf-8', { fatal: true });

interface Registration {
  readonly selector: EventSelector;
  readonly handler: WebhookHandler;
}

/** The outcome of claiming a payload's keys. */
type Claims =
  | {
      readonly ok: true;
      /** The events to dispatch, in document order. */
      readonly fresh: ReadonlyArray<WebhookEvent>;
      /** How many events were dropped as redeliveries. */
      readonly duplicates: number;
    }
  | {
      /** The store failed and `dedupeFailure` is `closed`: nothing may be dispatched. */
      readonly ok: false;
      readonly error: unknown;
    };

/** The handler call in flight while `handle()` waits within its budget. */
interface InFlight {
  current: { readonly event: WebhookEvent; readonly controller: AbortController } | undefined;
}

let reportFromAdapter: (router: WebhookRouter, error: unknown) => void;

/**
 * A framework-free webhook endpoint. It answers Meta's verification handshake,
 * checks the signature of every POST over the raw bytes, splits the payload into
 * typed events, claims each event's key so redeliveries are dropped, and
 * dispatches to the handlers registered with {@link WebhookRouter.on}, in
 * document order. Once the signature is valid the answer is 200, whatever the
 * handlers do; their errors go to `onError`.
 */
export class WebhookRouter {
  /** The largest body `handle()` accepts, in bytes. Adapters stop reading past it. */
  readonly maxBodyBytes: number;
  readonly #appSecrets: ReadonlyArray<string>;
  readonly #verifyToken: string;
  readonly #store: DedupeStore | undefined;
  readonly #ttlSeconds: number;
  readonly #failClosed: boolean;
  readonly #background: boolean;
  readonly #budgetMs: number;
  readonly #onError: NonNullable<WebhookRouterOptions['onError']>;
  /** Replaced, never mutated: each event runs the handlers registered when its turn comes. */
  #registrations: ReadonlyArray<Registration> = [];

  static {
    reportFromAdapter = (router, error) => router.#report(error, { phase: 'adapter' });
  }

  constructor(options: WebhookRouterOptions) {
    if (typeof options !== 'object' || options === null) {
      throw invalid('options with appSecret and verifyToken are required');
    }
    this.#appSecrets = appSecretsOf(options.appSecret);
    if (typeof options.verifyToken !== 'string' || options.verifyToken === '') {
      throw invalid('verifyToken must be a non-empty string');
    }
    this.#verifyToken = options.verifyToken;
    this.#store = storeOf(options.dedupe);
    this.#ttlSeconds = option(
      options.dedupeTtlSeconds,
      WEBHOOK_DEFAULTS.dedupeTtlSeconds,
      (value) => Number.isFinite(value) && value > 0,
      'dedupeTtlSeconds must be a positive number of seconds',
    );
    this.#failClosed =
      option(
        options.dedupeFailure,
        'open',
        (value) => value === 'open' || value === 'closed',
        "dedupeFailure must be 'open' or 'closed'",
      ) === 'closed';
    this.#background =
      option(
        options.dispatch,
        'await',
        (value) => value === 'await' || value === 'background',
        "dispatch must be 'await' or 'background'",
      ) === 'background';
    this.#budgetMs = option(
      options.dispatchBudgetMs,
      WEBHOOK_DEFAULTS.dispatchBudgetMs,
      (value) => Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_MS,
      `dispatchBudgetMs must be a number of milliseconds from 0 to ${MAX_TIMER_MS}`,
    );
    this.maxBodyBytes = option(
      options.maxBodyBytes,
      WEBHOOK_DEFAULTS.maxBodyBytes,
      (value) => Number.isSafeInteger(value) && value > 0,
      'maxBodyBytes must be a positive integer',
    );
    this.#onError = option(
      options.onError,
      logError,
      (value) => typeof value === 'function',
      'onError must be a function',
    );
  }

  /**
   * Register a handler for an event name, a group such as `'status'`, or `'*'`.
   * Handlers run in registration order. Returns a function that removes this
   * handler.
   */
  on<S extends EventSelector>(selector: S, handler: WebhookHandler<EventFor<S>>): () => void {
    if (!isSelector(selector)) {
      throw invalid(`"${String(selector)}" is not an event name, an event group or '*'`);
    }
    if (typeof handler !== 'function') throw invalid('a handler must be a function');
    const registration: Registration = { selector, handler: handler as WebhookHandler };
    this.#registrations = [...this.#registrations, registration];
    return () => {
      this.#registrations = this.#registrations.filter((entry) => entry !== registration);
    };
  }

  /**
   * Answer one HTTP request: the handshake for a GET, verification and dispatch
   * for a POST. Never rejects; problems become a status code and an `onError`
   * call.
   */
  async handle(request: WebhookRequest): Promise<WebhookResponse> {
    try {
      const method = request.method.toUpperCase();
      if (method === 'GET') return answerHandshake(queryOf(request), this.#verifyToken);
      if (method === 'POST') return await this.#post(request);
      const refused = refusal(405);
      return { ...refused, headers: { ...refused.headers, allow: 'GET, POST' } };
    } catch (error) {
      // Work after a valid signature reports its own failures and answers 200,
      // so only a failure before the signature is known to be valid gets here.
      this.#report(error, { phase: 'internal' });
      return refusal(500);
    }
  }

  /**
   * Split, deduplicate and dispatch a payload that was already verified and
   * parsed, for example in a queue worker. There is no signature check and no
   * time budget: it resolves once every handler has settled.
   *
   * Unreadable items and handler errors go to `onError` and are counted in the
   * result. It rejects only when the store fails and `dedupeFailure` is
   * `closed`, with the store's error, after releasing this payload's claims and
   * before any handler runs.
   */
  async dispatch(payload: unknown): Promise<DispatchResult> {
    const { events, issues } = this.#split(payload);
    const claims = await this.#claim(events);
    if (!claims.ok) throw claims.error;
    const handlerErrors = await this.#run(claims.fresh, undefined);
    return {
      events: events.length,
      dispatched: claims.fresh.length,
      duplicates: claims.duplicates,
      handlerErrors,
      issues,
    };
  }

  async #post(request: WebhookRequest): Promise<WebhookResponse> {
    const body: unknown = request.rawBody;
    if (!isBytes(body)) {
      this.#report(new MynaError(rawBodyMessage(body), { retryable: false }), { phase: 'adapter' });
      return refusal(500);
    }
    if (body.byteLength > this.maxBodyBytes) return refusal(413);
    const header = headerValue(request.headers, SIGNATURE_HEADER);
    const check = verifySignature(body, header, this.#appSecrets);
    if (!check.ok) {
      this.#report(new WebhookSignatureError(check.reason), { phase: 'signature' });
      return refusal(401);
    }
    try {
      return await this.#accept(body);
    } catch (error) {
      this.#report(error, { phase: 'internal' });
      return accepted();
    }
  }

  /** Everything after a valid signature: 200, except a fail-closed store failure. */
  async #accept(body: Uint8Array): Promise<WebhookResponse> {
    const payload = this.#parse(body);
    if (payload === UNREADABLE) return accepted();
    const claims = await this.#claim(this.#split(payload).events);
    if (!claims.ok) return refusal(503);
    if (claims.fresh.length > 0) {
      if (this.#background) this.#runLater(claims.fresh);
      else await this.#runWithinBudget(claims.fresh);
    }
    return accepted();
  }

  /** The body decoded as UTF-8 and parsed as JSON. Neither error names the body's content. */
  #parse(body: Uint8Array): unknown {
    let text: string;
    try {
      text = UTF8.decode(body);
    } catch {
      this.#report(new MynaError('The webhook body is not valid UTF-8', { retryable: false }), {
        phase: 'parse',
      });
      return UNREADABLE;
    }
    try {
      return JSON.parse(text);
    } catch {
      this.#report(new MynaError('The webhook body is not valid JSON', { retryable: false }), {
        phase: 'parse',
      });
      return UNREADABLE;
    }
  }

  #split(payload: unknown): WebhookEventsResult {
    const result = toWebhookEvents(payload);
    if (result.issues.length > 0) {
      this.#report(new ValidationError(issuesMessage(result.issues), result.issues), {
        phase: 'parse',
        issues: result.issues,
      });
    }
    return result;
  }

  /**
   * Claim every key in document order before any handler runs. Events without a
   * key are always dispatched; a key seen earlier in the same payload is a
   * duplicate without asking the store again.
   */
  async #claim(events: ReadonlyArray<WebhookEvent>): Promise<Claims> {
    const store = this.#store;
    if (store === undefined) return { ok: true, fresh: events, duplicates: 0 };
    const fresh: WebhookEvent[] = [];
    const held: string[] = [];
    const seen = new Set<string>();
    let duplicates = 0;
    for (const event of events) {
      const key = event.key;
      if (key === undefined || key === '') {
        fresh.push(event);
        continue;
      }
      if (seen.has(key)) {
        duplicates += 1;
        continue;
      }
      seen.add(key);
      let first: boolean;
      try {
        first = await store.claim(key, this.#ttlSeconds);
      } catch (error) {
        this.#report(error, { phase: 'dedupe', event });
        if (this.#failClosed) {
          await this.#release(store, held);
          return { ok: false, error };
        }
        fresh.push(event);
        continue;
      }
      if (first) {
        held.push(key);
        fresh.push(event);
      } else {
        duplicates += 1;
      }
    }
    return { ok: true, fresh, duplicates };
  }

  /** Undo this request's claims, best effort: a failed release is reported and skipped. */
  async #release(store: DedupeStore, keys: ReadonlyArray<string>): Promise<void> {
    for (const key of keys) {
      try {
        await store.release(key);
      } catch (error) {
        this.#report(error, { phase: 'dedupe' });
      }
    }
  }

  /**
   * Wait for the handlers up to the budget. When it runs out, the handler call
   * in flight is aborted, the timeout is reported, and the rest of the events
   * keep dispatching after the response.
   */
  async #runWithinBudget(events: ReadonlyArray<WebhookEvent>): Promise<void> {
    const inFlight: InFlight = { current: undefined };
    const run = this.#run(events, inFlight);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), this.#budgetMs);
    });
    const expired = await Promise.race([run.then(() => false), budget]);
    clearTimeout(timer);
    if (!expired) return;
    const call = inFlight.current;
    const error = new DOMException(
      `The handlers did not finish within the dispatch budget of ${this.#budgetMs} ms; ` +
        'the rest of the payload is dispatched after the response',
      'TimeoutError',
    );
    call?.controller.abort(error);
    this.#report(error, { phase: 'timeout', event: call?.event });
  }

  /** Answer first: dispatch once the response has gone out. */
  #runLater(events: ReadonlyArray<WebhookEvent>): void {
    setTimeout(() => {
      void this.#run(events, undefined);
    }, 0);
  }

  /**
   * Run the handlers of each event in document order, one call at a time, in
   * registration order. Never rejects; returns how many calls failed.
   */
  async #run(events: ReadonlyArray<WebhookEvent>, inFlight: InFlight | undefined): Promise<number> {
    let failures = 0;
    try {
      for (const event of events) {
        for (const handler of this.#handlersFor(event)) {
          if (await this.#call(handler, event, inFlight)) failures += 1;
        }
      }
    } catch (error) {
      this.#report(error, { phase: 'internal' });
    } finally {
      if (inFlight !== undefined) inFlight.current = undefined;
    }
    return failures;
  }

  /**
   * One handler call with its own signal. Resolves `true` when it failed, as
   * soon as it settles, or as soon as its signal is aborted: a call cut off by
   * the budget no longer holds up the rest of the payload. Such a call has been
   * reported once, as a timeout, so whatever it rejects with afterwards (the
   * abort reason, an `AbortError` from an API it passed the signal to, or any
   * other error) is swallowed.
   */
  #call(
    handler: WebhookHandler,
    event: WebhookEvent,
    inFlight: InFlight | undefined,
  ): Promise<boolean> {
    const controller = new AbortController();
    const { signal } = controller;
    if (inFlight !== undefined) inFlight.current = { event, controller };
    const fail = (error: unknown): true => {
      // A call cut off by the budget was already reported as a timeout.
      if (!signal.aborted) this.#report(error, { phase: 'handler', event });
      return true;
    };
    let result: unknown;
    try {
      result = handler(event, { signal });
    } catch (error) {
      return Promise.resolve(fail(error));
    }
    if (!isThenable(result)) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => resolve(false);
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(result).then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve(false);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          resolve(fail(error));
        },
      );
    });
  }

  #handlersFor(event: WebhookEvent): WebhookHandler[] {
    const group = groupOf(event.name);
    const handlers: WebhookHandler[] = [];
    for (const { selector, handler } of this.#registrations) {
      if (selector === '*' || selector === event.name || selector === group) handlers.push(handler);
    }
    return handlers;
  }

  /** Tell `onError`; whatever it throws or rejects with is ignored. */
  #report(error: unknown, context: WebhookErrorContext): void {
    try {
      const result = this.#onError(error, context);
      if (result !== undefined) Promise.resolve(result).catch(ignore);
    } catch {
      // An onError that throws changes nothing.
    }
  }
}

/**
 * Report a problem an adapter met while reading a request (for example a body a
 * framework already parsed) to the router's `onError`, with phase `adapter`.
 */
export function reportAdapterError(router: WebhookRouter, error: unknown): void {
  reportFromAdapter(router, error);
}

function ignore(): void {}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  );
}

/**
 * The default `onError`: one line with the phase, the event's name and the
 * error message. Never the key, which for some events holds a phone number, and
 * never the event's content.
 */
function logError(error: unknown, context: WebhookErrorContext): void {
  const { phase, event } = context;
  const subject = event === undefined ? '' : ` ${event.name}`;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`@mynakit/webhooks: ${phase}${subject}: ${message}`);
}

function invalid(message: string): MynaError {
  return new MynaError(`WebhookRouter: ${message}`, { retryable: false });
}

/** An option's value, or its default when absent; throws when present and invalid. */
function option<T>(
  value: T | undefined,
  fallback: T,
  valid: (value: T) => boolean,
  message: string,
): T {
  if (value === undefined) return fallback;
  if (!valid(value)) throw invalid(message);
  return value;
}

function appSecretsOf(value: unknown): ReadonlyArray<string> {
  const secrets: ReadonlyArray<unknown> =
    typeof value === 'string' ? [value] : Array.isArray(value) ? [...value] : [];
  const valid =
    secrets.length >= 1 &&
    secrets.length <= 2 &&
    secrets.every((secret) => typeof secret === 'string' && secret !== '');
  if (!valid) {
    throw invalid('appSecret must be one non-empty secret, or two while rotating');
  }
  return secrets as ReadonlyArray<string>;
}

function storeOf(value: WebhookRouterOptions['dedupe']): DedupeStore | undefined {
  if (value === undefined) return new MemoryDedupeStore();
  if (value === false) return undefined;
  const store = value as Partial<DedupeStore> | null;
  if (typeof store?.claim !== 'function' || typeof store.release !== 'function') {
    throw invalid('dedupe must be a DedupeStore with claim and release, or false');
  }
  return value;
}

function isSelector(value: unknown): value is EventSelector {
  return (
    value === '*' ||
    isWebhookEventName(value) ||
    (EVENT_GROUPS as ReadonlyArray<unknown>).includes(value)
  );
}

/** True for a `Uint8Array` (a Node `Buffer` is one), from this realm or another. */
function isBytes(value: unknown): value is Uint8Array {
  return (
    ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]'
  );
}

function rawBodyMessage(body: unknown): string {
  const got =
    body === undefined
      ? 'no body'
      : body === null
        ? 'null'
        : typeof body === 'object'
          ? 'an object'
          : `a ${typeof body}`;
  return (
    `The webhook body must reach the router as the raw bytes received, a Uint8Array, but it got ${got}. ` +
    'A body that was already parsed or decoded cannot be verified; read it raw, ' +
    "for example with express.raw({ type: 'application/json' })."
  );
}

/** One line about the unreadable parts: how many, and the first one's path and problem. */
function issuesMessage(issues: ReadonlyArray<ValidationIssue>): string {
  const [first] = issues;
  const where = first === undefined ? '' : `; first at ${pathOf(first.path)}: ${first.message}`;
  const count = issues.length === 1 ? 'One part' : `${issues.length} parts`;
  return `${count} of the webhook payload could not be read${where}`;
}

function pathOf(path: ReadonlyArray<PropertyKey>): string {
  return path.length === 0 ? '(root)' : path.map(String).join('.');
}

/** The query, from `request.query` when present, else from the URL's query string. */
function queryOf(request: WebhookRequest): URLSearchParams {
  const { query, url } = request;
  if (query !== undefined && query !== null) {
    if (typeof (query as URLSearchParams).getAll === 'function') return query as URLSearchParams;
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (typeof value === 'string') params.append(name, value);
      else if (Array.isArray(value)) {
        for (const item of value) if (typeof item === 'string') params.append(name, item);
      }
    }
    return params;
  }
  if (typeof url !== 'string') return new URLSearchParams();
  const start = url.indexOf('?');
  if (start === -1) return new URLSearchParams();
  const end = url.indexOf('#', start);
  return new URLSearchParams(url.slice(start + 1, end === -1 ? undefined : end));
}

/**
 * A header's value, matched case-insensitively. Several values (a repeated
 * header) are joined with `, `, which no signature matches.
 */
function headerValue(headers: WebhookRequest['headers'], name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? undefined;
  }
  const values: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string') values.push(item);
    }
  }
  return values.length === 0 ? undefined : values.join(', ');
}
