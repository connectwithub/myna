import type { z } from 'zod';
import {
  MetaApiError,
  type MetaErrorBody,
  MynaError,
  NetworkError,
  UnexpectedResponseError,
} from '../errors/errors.js';
import { MetaErrorResponseSchema } from '../schemas/common.js';
import {
  backoffDelay,
  DEFAULT_RETRY_POLICY,
  parseRetryAfter,
  type RetryPolicy,
  sleep,
} from './retry.js';

/** Graph API version used when none is configured. Bumped deliberately, with a changeset. */
export const DEFAULT_GRAPH_API_VERSION = 'v25.0';
/** Where the Graph API lives. */
export const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com';

/**
 * Hostname suffixes {@link GraphTransport.getBytes} sends the access token to by
 * default: the hosts Meta's media download URLs are served from. A suffix matches
 * the hostname itself or any subdomain of it (`fbsbx.com` matches
 * `lookaside.fbsbx.com`, not `notfbsbx.com`).
 */
export const DEFAULT_TRUSTED_HOSTS: ReadonlyArray<string> = Object.freeze([
  'facebook.com',
  'fbcdn.net',
  'fbsbx.com',
  'whatsapp.net',
  'whatsapp.com',
]);

/** How to reach the Graph API: the token, version, base URL, timeouts and retries. */
export interface TransportOptions {
  /** A system-user or business-integration token. Never logged or attached to errors. */
  accessToken: string;
  /** Graph API version, e.g. `"v23.0"`. Defaults to {@link DEFAULT_GRAPH_API_VERSION}. */
  apiVersion?: string | undefined;
  /** Override for tests and proxies. Defaults to {@link DEFAULT_GRAPH_BASE_URL}. */
  baseUrl?: string | undefined;
  /** Custom fetch, e.g. for an HTTP agent or instrumentation. Defaults to global `fetch`. */
  fetch?: typeof fetch | undefined;
  /** Per-request timeout in ms. Default 30 000. */
  timeoutMs?: number | undefined;
  /** Retry policy, or `false` to make exactly one attempt. */
  retry?: Partial<RetryPolicy> | false | undefined;
  /**
   * Hostname suffixes `getBytes` may send the access token to, in addition to
   * {@link DEFAULT_TRUSTED_HOSTS}. `"example.org"` matches `example.org` and
   * `cdn.example.org`, in any letter case, but not `notexample.org`. The host of
   * `baseUrl` is always trusted.
   */
  trustedHosts?: ReadonlyArray<string> | undefined;
}

/** One Graph API call for {@link GraphTransport.request}. */
export interface RequestOptions<S extends z.ZodType> {
  /** HTTP method. */
  method: 'GET' | 'POST' | 'DELETE';
  /** Path below the version segment, e.g. `"/123/messages"`. */
  path: string;
  /** Query parameters; `undefined` values are left out. */
  query?: Record<string, string | number | boolean | undefined> | undefined;
  /**
   * Sent as JSON, except a `FormData`, which goes out as `multipart/form-data`
   * exactly as given (fetch sets the boundary). A retry sends the same `FormData` again.
   */
  body?: unknown;
  /** Schema the success body must satisfy. */
  schema: S;
  /**
   * Whether repeating the request is harmless. Non-idempotent requests (sends)
   * are retried only when Meta answered with its own error object, which means it
   * rejected the request. A dropped connection or a bare 5xx from a gateway is
   * ambiguous — Meta may have accepted the message — so those are not retried.
   */
  idempotent: boolean;
}

/** Thin, typed wrapper over the Graph API: auth, versioning, retries, error mapping. */
export class GraphTransport {
  /** The Graph API version every path is sent under, e.g. `v25.0`. */
  readonly apiVersion: string;
  /** The base URL, without a trailing slash. */
  readonly baseUrl: string;
  readonly #accessToken: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #retry: RetryPolicy;
  readonly #baseHost: string | undefined;
  readonly #baseIsPlainHttp: boolean;
  readonly #trustedHosts: ReadonlyArray<string>;

  constructor(options: TransportOptions) {
    if (!options.accessToken) {
      throw new MynaError('accessToken is required', { retryable: false });
    }
    this.#accessToken = options.accessToken;
    this.apiVersion = options.apiVersion ?? DEFAULT_GRAPH_API_VERSION;
    this.baseUrl = (options.baseUrl ?? DEFAULT_GRAPH_BASE_URL).replace(/\/+$/, '');
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#retry =
      options.retry === false
        ? { ...DEFAULT_RETRY_POLICY, maxAttempts: 1 }
        : { ...DEFAULT_RETRY_POLICY, ...options.retry };
    const base = URL.canParse(this.baseUrl) ? new URL(this.baseUrl) : undefined;
    this.#baseHost = base && hostOf(base);
    this.#baseIsPlainHttp = base?.protocol === 'http:';
    this.#trustedHosts = [...DEFAULT_TRUSTED_HOSTS, ...(options.trustedHosts ?? [])]
      .map(normalizeHost)
      .filter((suffix) => suffix !== '');
  }

  /**
   * Make a Graph API call and return its body parsed with `options.schema`.
   * Failures throw the matching {@link MynaError}; retries follow the policy
   * and `options.idempotent`.
   */
  async request<S extends z.ZodType>(options: RequestOptions<S>): Promise<z.output<S>> {
    const url = this.#url(options.path, options.query);
    return this.#withRetries(options.idempotent, () => this.#once(url, options));
  }

  /**
   * GET an absolute URL that the Graph API handed out, such as a media download
   * URL, and return the body as bytes. The token goes in the `Authorization`
   * header, never in the URL. Retried like any read; failures map to the same
   * errors as {@link GraphTransport.request}.
   *
   * The token goes only to the host of the transport's `baseUrl` or to a trusted
   * host: the hostname equals, or is a subdomain of, an entry in
   * {@link DEFAULT_TRUSTED_HOSTS} or {@link TransportOptions.trustedHosts}
   * (which extends the default list). Any other host is refused with a
   * non-retryable `MynaError` before a request is made. The URL must also use
   * `https:`; plain `http:` is allowed only for the `baseUrl` host when `baseUrl`
   * itself is `http:` (the fake Graph API on 127.0.0.1). Trust is decided by
   * hostname alone, not port, so still pass only URLs that came from the Graph API.
   */
  async getBytes(url: string): Promise<{
    /** The response body. */
    bytes: Uint8Array;
    /** The response's `content-type`, when it had one. */
    contentType: string | undefined;
    /** HTTP status of the response. */
    status: number;
  }> {
    if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
      throw new MynaError('getBytes needs an absolute http(s) URL', { retryable: false });
    }
    const target = new URL(url);
    const host = hostOf(target);
    const isBaseHost = host === this.#baseHost;
    if (!isBaseHost && !this.#isTrustedSuffix(host)) {
      throw new MynaError(
        `refusing to send the access token to ${target.hostname}; it is not the baseUrl host or a trusted host`,
        { retryable: false },
      );
    }
    if (target.protocol !== 'https:' && !(isBaseHost && this.#baseIsPlainHttp)) {
      throw new MynaError(
        `refusing to send the access token over plain http to ${target.hostname}`,
        {
          retryable: false,
        },
      );
    }
    // The query of a download URL is a signature; keep it out of error messages.
    const label = `GET ${target.origin}${target.pathname}`;
    return this.#withRetries(true, async () => {
      const response = await this.#fetchOnce(target.href, { method: 'GET' }, label, true);
      const buffer = await readResponse(response, (r) => r.arrayBuffer(), label, true);
      const bytes = new Uint8Array(buffer);
      if (!response.ok) throw toMetaApiError(response, parseJson(new TextDecoder().decode(bytes)));
      return {
        bytes,
        contentType: response.headers.get('content-type') ?? undefined,
        status: response.status,
      };
    });
  }

  #isTrustedSuffix(host: string): boolean {
    return this.#trustedHosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  }

  async #withRetries<T>(idempotent: boolean, attemptOnce: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await attemptOnce();
      } catch (error) {
        const wait = this.#retryDelay(error, attempt, idempotent);
        if (wait === undefined) throw error;
        await sleep(wait);
      }
    }
  }

  #retryDelay(error: unknown, attempt: number, idempotent: boolean): number | undefined {
    if (attempt >= this.#retry.maxAttempts) return undefined;
    if (!(error instanceof MynaError) || !error.retryable) return undefined;
    if (!idempotent && error instanceof MetaApiError && error.body === undefined) return undefined;
    const backoff = backoffDelay(attempt, this.#retry);
    const requested = error instanceof MetaApiError ? error.retryAfterMs : undefined;
    return Math.min(this.#retry.maxDelayMs, Math.max(backoff, requested ?? 0));
  }

  async #once<S extends z.ZodType>(url: string, options: RequestOptions<S>): Promise<z.output<S>> {
    const label = `${options.method} ${options.path}`;
    const response = await this.#fetchOnce(
      url,
      { method: options.method, ...encodeBody(options.body) },
      label,
      options.idempotent,
    );
    const parsed = parseJson(
      await readResponse(response, (r) => r.text(), label, options.idempotent),
    );

    if (!response.ok) {
      // A 5xx without a Meta error object came from a gateway, not from Meta, so a
      // send may have been accepted. Meta's own errors and bare 4xx are definite.
      if (!options.idempotent && response.status >= 500 && extractErrorBody(parsed) === undefined) {
        throw new NetworkError(
          `${label} got HTTP ${response.status} from an intermediary, not from Meta; delivery is unknown`,
          { deliveryUnknown: true, httpStatus: response.status },
        );
      }
      throw toMetaApiError(response, parsed);
    }

    const result = options.schema.safeParse(parsed);
    if (!result.success) {
      throw new UnexpectedResponseError(`${label} returned a body Myna does not recognise`, {
        httpStatus: response.status,
        responseBody: parsed,
        issues: result.error.issues.map((i) => ({ path: i.path, message: i.message })),
      });
    }
    return result.data;
  }

  /** One fetch with the token and the timeout. A failure before any response is a `NetworkError`. */
  async #fetchOnce(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string | FormData },
    label: string,
    idempotent: boolean,
  ): Promise<Response> {
    try {
      return await this.#fetch(url, {
        method: init.method,
        headers: { authorization: `Bearer ${this.#accessToken}`, ...init.headers },
        body: init.body ?? null,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (cause) {
      throw new NetworkError(`${label} failed before a response arrived`, {
        deliveryUnknown: !idempotent,
        cause,
      });
    }
  }

  #url(path: string, query: RequestOptions<z.ZodType>['query']): string {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }
}

/** Code used when a failed response carried no Meta error object (e.g. a proxy error page). */
export const NO_META_CODE = -1;

/** Lower-case a hostname and drop surrounding dots, so `Example.ORG.` equals `example.org`. */
function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
}

function hostOf(url: URL): string {
  return normalizeHost(url.hostname);
}

function encodeBody(body: unknown): { headers?: Record<string, string>; body?: string | FormData } {
  if (body === undefined) return {};
  if (body instanceof FormData) return { body };
  return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

/**
 * Read a response body. The connection can still drop (or the timeout fire)
 * after the status line arrived; that is a `NetworkError` like a failed fetch.
 */
async function readResponse<T>(
  response: Response,
  read: (response: Response) => Promise<T>,
  label: string,
  idempotent: boolean,
): Promise<T> {
  try {
    return await read(response);
  } catch (cause) {
    throw new NetworkError(`${label} lost its connection while reading the response`, {
      deliveryUnknown: !idempotent,
      cause,
    });
  }
}

function parseJson(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toMetaApiError(response: Response, parsed: unknown): MetaApiError {
  const body = extractErrorBody(parsed);
  return MetaApiError.from({
    code: body?.code ?? NO_META_CODE,
    message: body?.message ?? `HTTP ${response.status} ${response.statusText}`.trim(),
    httpStatus: response.status,
    subcode: body?.error_subcode,
    type: body?.type,
    details: body?.error_data?.details,
    fbtraceId: body?.fbtrace_id,
    retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
    body,
  });
}

/** Meta's `error` object, or `undefined` when the body is not a Graph API error response. */
function extractErrorBody(parsed: unknown): MetaErrorBody | undefined {
  const result = MetaErrorResponseSchema.safeParse(parsed);
  return result.success ? result.data.error : undefined;
}
