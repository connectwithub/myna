import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** Why a signature was refused: no header, a header of the wrong shape, or a wrong digest. */
export type SignatureFailureReason = 'missing' | 'malformed' | 'mismatch';

/** The outcome of {@link verifySignature}. */
export type SignatureCheck =
  | {
      /** The signature matches one of the secrets. */
      readonly ok: true;
    }
  | {
      /** The signature was refused. */
      readonly ok: false;
      /** Why it was refused. */
      readonly reason: SignatureFailureReason;
    };

const PREFIX = 'sha256=';
const HEADER = /^sha256=[0-9a-f]{64}$/i;

/**
 * The `X-Hub-Signature-256` value Meta sends with a body: `sha256=` followed by
 * the lowercase hex HMAC-SHA256 of the exact bytes, keyed with the app secret.
 * A string body is signed as UTF-8.
 */
export function computeSignature(body: Uint8Array | string, appSecret: string): string {
  return PREFIX + createHmac('sha256', appSecret).update(body).digest('hex');
}

/**
 * Check an `X-Hub-Signature-256` header against the exact bytes received.
 *
 * The header must be `sha256=` followed by 64 hex digits. Its digest is compared
 * in constant time with the HMAC of `body` under every secret given (one, or two
 * while rotating), without stopping at the first match, so the time taken does
 * not reveal which secret matched.
 *
 * @param body The request body exactly as received, before any decoding.
 * @param header The header's value, or `undefined` when the request had none.
 * @param appSecrets The app secret, or the secrets accepted during a rotation.
 */
export function verifySignature(
  body: Uint8Array,
  header: string | undefined,
  appSecrets: string | ReadonlyArray<string>,
): SignatureCheck {
  if (header === undefined || header === '') return { ok: false, reason: 'missing' };
  if (!HEADER.test(header)) return { ok: false, reason: 'malformed' };
  const received = Buffer.from(header.slice(PREFIX.length), 'hex');
  let matched = false;
  for (const secret of typeof appSecrets === 'string' ? [appSecrets] : appSecrets) {
    const expected = createHmac('sha256', secret).update(body).digest();
    matched = timingSafeEqual(expected, received) || matched;
  }
  return matched ? { ok: true } : { ok: false, reason: 'mismatch' };
}

/**
 * Compare two strings without revealing where they differ or how long either is:
 * both are hashed with SHA-256 and the digests compared in constant time. The
 * handshake compares the verify token with it.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}
