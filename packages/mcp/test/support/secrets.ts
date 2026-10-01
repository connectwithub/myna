import { expect } from 'vitest';

/** An access token canary, shaped like a Meta token (`EAA` and at least 20 letters and digits). */
export const TOKEN_CANARY = 'EAACanary0Token1Must2Never3Leave4The5Process';

/** An app secret canary. */
export const APP_SECRET_CANARY = 'appsecretcanary0b5e1a2c3d4e5f6a7';

/** An HTTP bearer token canary, longer than the 32-character minimum. */
export const HTTP_TOKEN_CANARY = 'httptokencanary-7f3a9c1e5b2d8f4a6c0e-9b8d';

/** Each canary with a fragment of it: a leak of the fragment counts as a leak. */
export const CANARIES: ReadonlyArray<{ readonly name: string; readonly fragment: string }> = [
  { name: 'access token', fragment: 'Canary0Token1Must2' },
  { name: 'app secret', fragment: 'secretcanary0b5e1a' },
  { name: 'HTTP token', fragment: 'tokencanary-7f3a9c' },
];

/**
 * `value` as text, as far as it can be serialised: JSON for plain data, with
 * errors (message, stack and cause), maps, sets and byte arrays spelled out.
 */
export function serialise(value: unknown): string {
  if (typeof value === 'string') return value;
  const seen = new WeakSet<object>();
  const text = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return item.toString();
    if (typeof item === 'function') return `[function ${item.name}]`;
    if (typeof item !== 'object' || item === null) return item;
    if (seen.has(item)) return '[circular]';
    seen.add(item);
    if (item instanceof Error) {
      return {
        ...item,
        name: item.name,
        message: item.message,
        stack: item.stack,
        cause: item.cause,
      };
    }
    if (item instanceof Map) return { map: [...item.entries()] };
    if (item instanceof Set) return { set: [...item.values()] };
    if (item instanceof Uint8Array) return { bytes: Buffer.from(item).toString('latin1') };
    return item;
  });
  return text ?? String(value);
}

/** The names of the canaries found in `value`, once serialised. */
export function findSecrets(value: unknown): string[] {
  const text = serialise(value);
  return CANARIES.filter((canary) => text.includes(canary.fragment)).map((canary) => canary.name);
}

/** Fail the test when any canary, or a fragment of one, appears in `value`. */
export function expectNoSecrets(value: unknown): void {
  expect(findSecrets(value), 'a secret leaked').toEqual([]);
}
