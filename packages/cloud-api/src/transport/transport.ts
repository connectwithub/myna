import type { z } from 'zod';
import {
  MetaApiError,
  type MetaErrorBody,
  MynaError,
  NetworkError,
  UnexpectedResponseError,
} from '../errors/errors.js';
import {
  backoffDelay,
  DEFAULT_RETRY_POLICY,
  parseRetryAfter,
  type RetryPolicy,
  sleep,
} from './retry.js';

/** Graph API version used when none is configured. Bumped deliberately, with a changeset. */
export const DEFAULT_GRAPH_API_VERSION = 'v25.0';
export const DEFAULT_GRAPH_BASE_URL = 'https://graph.facebook.com';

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
}

export interface RequestOptions<S extends z.ZodType> {
  method: 'GET' | 'POST' | 'DELETE';
  /** Path below the version segment, e.g. `"/123/messages"`. */
  path: string;
  query?: Record<string, string | number | boolean | undefined> | undefined;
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
  readonly apiVersion: string;
  readonly baseUrl: string;
  readonly #accessToken: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #retry: RetryPolicy;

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
  }

  async request<S extends z.ZodType>(options: RequestOptions<S>): Promise<z.output<S>> {
    const url = this.#url(options.path, options.query);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#once(url, options);
      } catch (error) {
        const wait = this.#retryDelay(error, attempt, options.idempotent);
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
    const headers: Record<string, string> = { authorization: `Bearer ${this.#accessToken}` };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: options.method,
        headers,
        body: body ?? null,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (cause) {
      throw new NetworkError(`${options.method} ${options.path} failed before a response arrived`, {
        deliveryUnknown: !options.idempotent,
        cause,
      });
    }

    const parsed = await readJson(response);

    if (!response.ok) {
      // A 5xx without a Meta error object came from a gateway, not from Meta, so a
      // send may have been accepted. Meta's own errors and bare 4xx are definite.
      if (!options.idempotent && response.status >= 500 && extractErrorBody(parsed) === undefined) {
        throw new NetworkError(
          `${options.method} ${options.path} got HTTP ${response.status} from an intermediary, not from Meta; delivery is unknown`,
          { deliveryUnknown: true, httpStatus: response.status },
        );
      }
      throw toMetaApiError(response, parsed);
    }

    const result = options.schema.safeParse(parsed);
    if (!result.success) {
      throw new UnexpectedResponseError(
        `${options.method} ${options.path} returned a body Myna does not recognise`,
        {
          httpStatus: response.status,
          responseBody: parsed,
          issues: result.error.issues.map((i) => ({ path: i.path, message: i.message })),
        },
      );
    }
    return result.data;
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

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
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
    code: typeof body?.code === 'number' ? body.code : NO_META_CODE,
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

function extractErrorBody(parsed: unknown): MetaErrorBody | undefined {
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const error = (parsed as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return undefined;
  return error as MetaErrorBody;
}
