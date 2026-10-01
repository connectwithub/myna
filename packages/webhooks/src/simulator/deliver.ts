import { MynaError } from '@mynakit/cloud-api';
import type { WebhookRequest } from '../router/types.js';
import type { DeliveryTarget } from './types.js';

/** The hosts the simulator delivers to without `allowRemote`. */
const LOOPBACK_HOSTS = 'localhost, 127.0.0.0/8 or ::1';

/**
 * True for `localhost`, an address in `127.0.0.0/8` and `::1`. `hostname` is a
 * WHATWG URL's, so other spellings of these addresses (`127.1`, `0x7f.0.0.1`,
 * `[0:0:0:0:0:0:0:1]`) are already normalised.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Why the simulator may not POST to `target`, or `undefined` when it may: the
 * URL must be `http:` or `https:`, and its host loopback unless `allowRemote`.
 * The reason names the host, never the full URL, which may carry a token.
 */
export function deliveryProblem(target: string | URL, allowRemote: boolean): string | undefined {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return 'the delivery URL is not a valid absolute URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `the delivery URL must use http or https, not ${url.protocol.slice(0, -1)}`;
  }
  if (!allowRemote && !isLoopbackHostname(url.hostname)) {
    return `refusing to deliver to ${url.hostname}: only loopback hosts (${LOOPBACK_HOSTS}) are allowed unless allowRemote is set`;
  }
  return undefined;
}

/**
 * Deliver a signed request to a router in this process, or POST it to a URL
 * (loopback hosts only unless `allowRemote`). A URL that is not allowed throws
 * before any request is made. Redirects are not followed, so an answer cannot
 * send the payload on to another host.
 */
export async function deliverRequest(
  target: DeliveryTarget,
  request: WebhookRequest,
  options: { readonly allowRemote: boolean },
): Promise<{ status: number; body: string }> {
  if (typeof target === 'string' || target instanceof URL) {
    const problem = deliveryProblem(target, options.allowRemote);
    if (problem !== undefined)
      throw new MynaError(`Cannot deliver: ${problem}`, { retryable: false });
    const response = await fetch(target, {
      method: request.method,
      headers: toHeaders(request.headers),
      ...(request.rawBody === undefined ? {} : { body: request.rawBody }),
      redirect: 'manual',
    });
    return { status: response.status, body: await response.text() };
  }
  const response = await target.handle(request);
  return { status: response.status, body: response.body };
}

/** Fetch `Headers` from either header form a {@link WebhookRequest} allows. */
function toHeaders(headers: WebhookRequest['headers']): Headers {
  if (headers instanceof Headers) return headers;
  const out = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string') out.append(name, value);
    else if (value !== undefined) for (const item of value) out.append(name, item);
  }
  return out;
}
