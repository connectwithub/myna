import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HANDLER_ROUTES } from './handlers/index.js';
import {
  type AcceptedMessage,
  createFakeState,
  FAKE_DEFAULTS,
  type FakeRoute,
  type FakeState,
  type FakeStoredMedia,
  type FakeStoredTemplate,
  normalisePhone,
  OBJECT_PARAMS,
  parseBody,
  readBody,
  sendError,
  sendUnsupported,
} from './state.js';

/** How to start the fake: its ids and token, its seeded state and its rules. */
export interface FakeGraphApiOptions {
  /** Token the fake accepts. Default `"test-access-token"`. */
  accessToken?: string;
  /** Phone-number id the fake owns. Default `"100000000000001"`. */
  phoneNumberId?: string;
  /** Business account id the fake owns, for template management. Default `"200000000000001"`. */
  businessAccountId?: string;
  /**
   * Mimic a Meta test number: only these phone numbers are accepted in `to`,
   * others get error 131030. Omit to accept any recipient. A send by `recipient`
   * gets 131030 too whenever the list is set, as on a Meta test number, because
   * test numbers do not deliver to business-scoped user ids.
   */
  allowedRecipients?: ReadonlyArray<string>;
  /**
   * Templates the business account starts with (and returns to on `reset()`), in
   * list order. `disable_ios_autofill` and `is_primary_device_delivery_only`, which
   * Meta returns on every template, are `false` unless a template sets them.
   */
  templates?: ReadonlyArray<FakeStoredTemplate>;
  /**
   * Fields of the phone number record, in Meta's field names, merged over the
   * defaults: `display_phone_number` `+1 555-000-0000`, `verified_name`
   * `Myna Test`, `quality_rating` `GREEN`, `code_verification_status`
   * `NOT_VERIFIED`, `throughput` `{ level: 'STANDARD' }` and
   * `whatsapp_business_manager_messaging_limit` `TIER_250`. `id` is always
   * `phoneNumberId`. `GET /{phone-number-id}` answers from this record, and
   * `reset()` returns to it.
   */
  phoneNumber?: Record<string, unknown>;
  /**
   * Fields of the business profile, in Meta's field names, merged over the
   * defaults (`messaging_product` `whatsapp`, `about` `Myna test number`,
   * `vertical` `OTHER`). Read-only fields such as `profile_picture_url` can be
   * seeded here. Profile reads answer from this record, updates change it, and
   * `reset()` returns to it.
   */
  businessProfile?: Record<string, unknown>;
  /** Page size of a template list request that sends no `limit`. Default 25. */
  templatePageSize?: number;
  /**
   * Answer a template send that names a template or language the fake does not
   * hold with error 132001, and a template of category `AUTHENTICATION` sent to a
   * `recipient` with error 131062, as Meta does. Default false: any template send
   * is accepted.
   */
  strictTemplates?: boolean;
  /** Port to bind on 127.0.0.1. Default 0 (any free port). */
  port?: number;
}

/** A failure queued with {@link FakeGraphApi.failNext}. */
export type FakeFailure =
  /** Meta's error envelope with this code. */
  | {
      /** Answer with a Meta error. */
      kind: 'meta-error';
      /** HTTP status, e.g. `400` or `429`. */
      status: number;
      /** Meta's error code, e.g. `130429`. */
      code: number;
      /** `error_subcode`, when the error has one. */
      subcode?: number;
      /** The message. Default `(#code) Simulated error`. */
      message?: string;
      /** `error_data.details`, when given. */
      details?: string;
      /** Send a `Retry-After` header with this many seconds. */
      retryAfterSeconds?: number;
    }
  /** A non-JSON error page, as a load balancer would return. */
  | {
      /** Answer with an HTML error page. */
      kind: 'gateway-error';
      /** HTTP status, e.g. `502`. */
      status: number;
    }
  /** Close the socket without answering. */
  | {
      /** Close the connection. */
      kind: 'drop-connection';
    };

/** One request the fake received, as {@link FakeGraphApi.requests} logs it. */
export interface RecordedRequest {
  /** HTTP method, e.g. `POST`. */
  method: string;
  /** Path without the query string. */
  path: string;
  /** Query parameters; the last value wins when a name repeats. */
  query: Record<string, string>;
  /** Request headers, names in lower case. */
  headers: IncomingMessage['headers'];
  /** Parsed JSON, a `FormData` for multipart uploads, other bodies as text, `undefined` when empty. */
  body: unknown;
}

/** A running fake Graph API, from {@link startFakeGraphApi}. */
export interface FakeGraphApi {
  /** Pass as `baseUrl` to the client. */
  readonly baseUrl: string;
  /** The token the fake accepts. */
  readonly accessToken: string;
  /** The phone-number id the fake owns. */
  readonly phoneNumberId: string;
  /** The business account id the fake owns. */
  readonly businessAccountId: string;
  /** Every request received, in order. */
  readonly requests: ReadonlyArray<RecordedRequest>;
  /** Messages the fake accepted, in order. */
  readonly accepted: ReadonlyArray<AcceptedMessage>;
  /** Mark-as-read requests the fake accepted, in order. Not counted in `accepted`. */
  readonly readReceipts: ReadonlyArray<AcceptedMessage>;
  /** Uploaded media by media id. Records are live, so a test can alter one. */
  readonly media: ReadonlyMap<string, FakeStoredMedia>;
  /** The business account's templates, in list order. */
  readonly templates: ReadonlyArray<FakeStoredTemplate>;
  /** The phone number record as it is now, in Meta's field names. */
  readonly phoneNumber: Readonly<Record<string, unknown>>;
  /** The business profile as it is now, updates included, in Meta's field names. */
  readonly businessProfile: Readonly<Record<string, unknown>>;
  /**
   * Queue a failure. Failures are used in the order they were queued, one per
   * request. Without options, the next request gets it, whatever it is.
   *
   * With `when`, only a request the predicate accepts takes the failure; other
   * requests pass it by and take the next failure that applies to them, or
   * none. This aims a failure at one recipient among concurrent sends:
   *
   * ```ts
   * graph.failNext(
   *   { kind: 'meta-error', status: 400, code: 131026 },
   *   { when: (request) => (request.body as { to?: string } | undefined)?.to === '15550001234' },
   * );
   * ```
   *
   * @param failure What to answer with.
   * @param options Which requests the failure applies to, and how many of them it fails.
   * @throws {RangeError} when `times` is not a positive integer.
   */
  failNext(
    failure: FakeFailure,
    options?: {
      /**
       * Apply the failure only to a request this returns true for. It sees the
       * request as {@link FakeGraphApi.requests} records it. Default: any request.
       */
      when?: ((request: RecordedRequest) => boolean) | undefined;
      /** Fail this many matching requests, one after another. Default 1. */
      times?: number | undefined;
    },
  ): void;
  /**
   * Clear recorded requests, accepted sends, read receipts, uploaded media and
   * queued failures, and restore the seeded templates, phone number and
   * business profile.
   */
  reset(): void;
  /** Stop the server and drop open connections. */
  close(): Promise<void>;
}

/** A failure waiting in the queue, with the requests it still applies to. */
export interface QueuedFailure {
  readonly failure: FakeFailure;
  readonly when: ((request: RecordedRequest) => boolean) | undefined;
  /** How many more matching requests it fails. */
  remaining: number;
}

/** A route with its pattern split into segments. */
export interface CompiledRoute {
  route: FakeRoute;
  segments: ReadonlyArray<string>;
}

const ROUTES = compileRoutes(HANDLER_ROUTES);

/**
 * Start an in-process stand-in for the Graph API endpoints Myna uses. It speaks
 * Meta's wire format — the same envelopes, error shapes and codes — so client
 * code can be exercised over real HTTP without a Meta account.
 *
 * A send is validated as `MessagesApi.send` validates it. One departure from
 * Meta follows: a send naming both `to` and `recipient` is refused with error
 * 100, where Meta accepts it and sends to `to`.
 */
export async function startFakeGraphApi(options: FakeGraphApiOptions = {}): Promise<FakeGraphApi> {
  const templatePageSize = options.templatePageSize ?? FAKE_DEFAULTS.templatePageSize;
  if (!Number.isInteger(templatePageSize) || templatePageSize < 1) {
    throw new RangeError('templatePageSize must be a positive integer');
  }
  const requests: RecordedRequest[] = [];
  const failures: QueuedFailure[] = [];

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendError(res, 500, { code: 1, message: 'Fake Graph API crashed' });
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const { state, reset } = createFakeState({
    baseUrl,
    accessToken: options.accessToken ?? FAKE_DEFAULTS.accessToken,
    phoneNumberId: options.phoneNumberId ?? FAKE_DEFAULTS.phoneNumberId,
    businessAccountId: options.businessAccountId ?? FAKE_DEFAULTS.businessAccountId,
    allowedRecipients: options.allowedRecipients?.map(normalisePhone),
    templates: options.templates ?? [],
    phoneNumber: options.phoneNumber ?? {},
    businessProfile: options.businessProfile ?? {},
    templatePageSize,
    strictTemplates: options.strictTemplates ?? false,
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', baseUrl);
    const method = req.method ?? 'GET';
    const rawBody = await readBody(req);
    const body = await parseBody(rawBody, req.headers['content-type']);
    const recorded: RecordedRequest = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
    };
    requests.push(recorded);

    const failure = takeFailure(failures, recorded);
    if (failure) return fail(res, failure);

    if (req.headers.authorization !== `Bearer ${state.accessToken}`) {
      return sendError(res, 401, {
        code: 190,
        type: 'OAuthException',
        message: 'Invalid OAuth access token - Cannot parse access token',
      });
    }

    const match = matchRoute(ROUTES, method, url.pathname, state);
    if (!match) return sendUnsupported(res, method, objectIdOf(url.pathname));
    await match.route.handler({
      state,
      req: {
        method: match.route.method,
        url,
        params: match.params,
        headers: req.headers,
        rawBody,
        body,
      },
      res,
    });
  }

  return {
    baseUrl,
    accessToken: state.accessToken,
    phoneNumberId: state.phoneNumberId,
    businessAccountId: state.businessAccountId,
    requests,
    accepted: state.accepted,
    readReceipts: state.readReceipts,
    media: state.media,
    templates: state.templates,
    get phoneNumber() {
      return state.phoneNumber;
    },
    get businessProfile() {
      return state.businessProfile;
    },
    failNext: (failure, options = {}) => {
      const times = options.times ?? 1;
      if (!Number.isInteger(times) || times < 1) {
        throw new RangeError('times must be a positive integer');
      }
      failures.push({ failure, when: options.when, remaining: times });
    },
    reset: () => {
      requests.length = 0;
      failures.length = 0;
      reset();
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * Split route patterns into segments, refusing two routes that would claim the
 * same requests (same method and shape, with the same object parameters).
 */
export function compileRoutes(routes: ReadonlyArray<FakeRoute>): CompiledRoute[] {
  const seen = new Set<string>();
  return routes.map((route) => {
    const segments = splitPath(route.path);
    const shape = segments.map((s) => (isParam(s) && !isObjectParam(s) ? ':' : s)).join('/');
    const key = `${route.unversioned ? 'unversioned ' : ''}${route.method} /${shape}`;
    if (seen.has(key)) throw new Error(`Two fake routes claim ${route.method} ${route.path}`);
    seen.add(key);
    return { route, segments };
  });
}

/**
 * Find the first route that matches a request path. Versioned routes match below
 * a leading `/vNN.N` segment; unversioned routes match paths without one.
 */
export function matchRoute(
  routes: ReadonlyArray<CompiledRoute>,
  method: string,
  pathname: string,
  state: FakeState,
): { route: FakeRoute; params: Record<string, string> } | undefined {
  const parts = splitPath(pathname);
  const versioned = isVersion(parts[0]);
  const rest = versioned ? parts.slice(1) : parts;
  for (const { route, segments } of routes) {
    if (route.method !== method) continue;
    if (Boolean(route.unversioned) === versioned || segments.length !== rest.length) continue;
    const params = matchSegments(segments, rest, state);
    if (params) return { route, params };
  }
  return undefined;
}

function matchSegments(
  pattern: ReadonlyArray<string>,
  parts: ReadonlyArray<string>,
  state: FakeState,
): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  for (const [i, segment] of pattern.entries()) {
    const part = parts[i] ?? '';
    if (!isParam(segment)) {
      if (segment !== part) return undefined;
      continue;
    }
    const value = decode(part);
    const name = segment.slice(1);
    if (value === undefined) return undefined;
    if (isObjectParam(segment) && !OBJECT_PARAMS[name]?.(value, state)) return undefined;
    params[name] = value;
  }
  return params;
}

/**
 * The first queued failure that applies to a request, used up by one. Failures
 * whose `when` rejects the request stay queued, in place.
 */
export function takeFailure(
  queue: QueuedFailure[],
  request: RecordedRequest,
): FakeFailure | undefined {
  const index = queue.findIndex((entry) => entry.when === undefined || entry.when(request));
  const entry = queue[index];
  if (entry === undefined) return undefined;
  entry.remaining -= 1;
  if (entry.remaining === 0) queue.splice(index, 1);
  return entry.failure;
}

function fail(res: ServerResponse, failure: FakeFailure): void {
  switch (failure.kind) {
    case 'drop-connection':
      res.socket?.destroy();
      return;
    case 'gateway-error':
      res.writeHead(failure.status, { 'content-type': 'text/html' });
      res.end('<html><body>Bad gateway</body></html>');
      return;
    case 'meta-error':
      sendError(
        res,
        failure.status,
        {
          code: failure.code,
          ...(failure.subcode === undefined ? {} : { error_subcode: failure.subcode }),
          type: 'OAuthException',
          message: failure.message ?? `(#${failure.code}) Simulated error`,
          ...(failure.details === undefined
            ? {}
            : { error_data: { messaging_product: 'whatsapp', details: failure.details } }),
        },
        failure.retryAfterSeconds,
      );
  }
}

/** The object a Graph path addresses: the first segment after the version. */
function objectIdOf(pathname: string): string | undefined {
  const parts = splitPath(pathname);
  const id = isVersion(parts[0]) ? parts[1] : undefined;
  return id === undefined ? undefined : decode(id);
}

function splitPath(path: string): string[] {
  return path.split('/').filter((s) => s !== '');
}

function isVersion(segment: string | undefined): boolean {
  return segment !== undefined && /^v\d+\.\d+$/.test(segment);
}

function isParam(segment: string): boolean {
  return segment.startsWith(':');
}

function isObjectParam(segment: string): boolean {
  return isParam(segment) && Object.hasOwn(OBJECT_PARAMS, segment.slice(1));
}

function decode(segment: string): string | undefined {
  try {
    const value = decodeURIComponent(segment);
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}
