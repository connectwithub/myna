/** What a secret is replaced with. */
export const REDACTED = '[redacted]';

/**
 * Replaces the server's secrets in everything that leaves it: content blocks,
 * structured content, JSON-RPC error messages and log lines.
 */
export interface Redactor {
  /** `value` with every secret replaced by {@link REDACTED}. */
  text(value: string): string;
  /**
   * A copy of `value` with every string inside it redacted: in arrays and plain
   * objects, keys included. Other objects are returned as they are.
   */
  value<T>(value: T): T;
}

/**
 * A redactor for the given secrets; unset ones are skipped. Each secret is also
 * matched in its JSON-escaped and URL-encoded forms, so a secret inside a
 * serialised body or a query string is caught as well.
 */
export function createRedactor(secrets: ReadonlyArray<string | undefined>): Redactor {
  const needles = [
    ...new Set(
      secrets
        .filter((secret): secret is string => typeof secret === 'string' && secret !== '')
        .flatMap((secret) => [
          secret,
          JSON.stringify(secret).slice(1, -1),
          encodeURIComponent(secret),
        ]),
    ),
  ].sort((a, b) => b.length - a.length);

  const text = (value: string): string => {
    let result = value;
    for (const needle of needles) {
      if (result.includes(needle)) result = result.split(needle).join(REDACTED);
    }
    return result;
  };

  const walk = (value: unknown, seen: WeakMap<object, unknown>): unknown => {
    if (typeof value === 'string') return text(value);
    if (typeof value !== 'object' || value === null) return value;
    const known = seen.get(value);
    if (known !== undefined) return known;
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      seen.set(value, copy);
      for (const item of value) copy.push(walk(item, seen));
      return copy;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    for (const [key, item] of Object.entries(value)) copy[text(key)] = walk(item, seen);
    return copy;
  };

  return Object.freeze({
    text: needles.length === 0 ? (value: string) => value : text,
    value: <T>(value: T): T => (needles.length === 0 ? value : (walk(value, new WeakMap()) as T)),
  });
}
