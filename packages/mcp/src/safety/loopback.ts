/** The hosts the HTTP transport may bind: loopback only. */
export const LOOPBACK_BIND_HOSTS = Object.freeze(['127.0.0.1', '::1', 'localhost'] as const);

/** A host the HTTP transport may bind. */
export type LoopbackBindHost = (typeof LOOPBACK_BIND_HOSTS)[number];

/** True when `host` is one of {@link LOOPBACK_BIND_HOSTS}. */
export function isLoopbackBindHost(host: string): host is LoopbackBindHost {
  return (LOOPBACK_BIND_HOSTS as ReadonlyArray<string>).includes(host);
}

/**
 * True when `value` is an `http:` or `https:` URL on this machine: `localhost`,
 * an address in `127.0.0.0/8`, or `[::1]`. Simulated webhooks go only to such URLs.
 */
export function isLoopbackUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]') return true;
  const octets = host.split('.');
  return (
    octets.length === 4 &&
    octets[0] === '127' &&
    octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
  );
}
