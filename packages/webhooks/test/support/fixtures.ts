import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRecordedWebhook } from '../../src/simulator/recorded.js';
import type { RecordedWebhook } from '../../src/simulator/types.js';
import { ACCESS_TOKEN_PATTERN, isPlaceholder, MIN_SUBSTRING_LENGTH } from './scrub.js';

/** `packages/webhooks/test/fixtures/`. */
export const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

/** A recorded webhook and the file it came from. */
export interface LoadedFixture extends RecordedWebhook {
  /** Path below the fixtures directory, e.g. `messages/text.json`. */
  readonly file: string;
}

/** Every `.json` file below `root`, as sorted paths relative to it. Empty when `root` is missing. */
export function listFixtureFiles(root: string = FIXTURES_DIR): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.split(sep).join('/'))
    .sort();
}

/**
 * Read every fixture below `root` as a {@link RecordedWebhook}. A file that is not
 * JSON, or fails the format check, throws, naming the file.
 */
export function loadFixtures(root: string = FIXTURES_DIR): LoadedFixture[] {
  return listFixtureFiles(root).map((file) => {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(join(root, file), 'utf8'));
    } catch {
      throw new Error(`Fixture ${file} is not valid JSON`);
    }
    return { ...parseRecordedWebhook(value, `Fixture ${file}`), file };
  });
}

/**
 * Write an already scrubbed recording to `<root>/<file>`. Refuses a path outside
 * `root` or not ending in `.json`, and refuses to write when any of `secrets`, or
 * anything shaped like an access token, is still in it. Returns the path written.
 */
export function writeFixture(
  file: string,
  recording: RecordedWebhook,
  secrets: Readonly<Record<string, string>>,
  root: string = FIXTURES_DIR,
): string {
  const target = resolve(root, file);
  const inside = relative(root, target);
  if (
    inside === '' ||
    inside.split(sep)[0] === '..' ||
    isAbsolute(inside) ||
    !file.endsWith('.json')
  ) {
    throw new Error(`Fixtures are written only as .json files under ${root}`);
  }
  const text = `${JSON.stringify(parseRecordedWebhook(recording, file), null, 2)}\n`;
  const leaks = findSecrets(text, secrets);
  if (leaks.length > 0) {
    throw new Error(`Refusing to write ${file}: it still holds ${leaks.join(', ')}`);
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  return target;
}

/** A run of 10 to 15 digits, with an optional plus, that is not part of a longer token. */
export const PHONE_SHAPE = /(?<![\w+])\+?\d{10,15}(?!\w)/g;

/** An international number written with spaces, dashes, dots or brackets between its digits. */
const SPACED_PHONE_SHAPE = /(?<![\w+])\+\d(?:[ ().-]{0,2}\d){9,14}(?!\w)/g;

/** 32 hexadecimal digits, the shape of an app secret, and not part of a longer run. */
export const SECRET_SHAPE = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/i;

/**
 * A run of standard or URL-safe base64, optionally padded, that is not part of a
 * longer word. Only runs of 16 characters or more, padding included, are decoded.
 */
const BASE64_RUN = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{14,}={0,2}(?![A-Za-z0-9+/_=-])/g;

/** Shorter runs are too short to hide a phone number or a token. */
const MIN_BASE64_LENGTH = 16;

/** How many times base64 inside decoded base64 is followed. */
const MAX_BASE64_DEPTH = 3;

/** Separators a phone number may be written with: spaces, dashes, dots, brackets, plus signs. */
const PHONE_SEPARATORS = '[\\s().+-]{0,3}';

/** True when most of `text` is printable characters, so it is writing and not binary data. */
function isMostlyText(text: string): boolean {
  let printable = 0;
  let total = 0;
  for (const char of text) {
    total += 1;
    const code = char.codePointAt(0) ?? 0;
    const isSpace = code === 9 || code === 10 || code === 13;
    if (isSpace || (code >= 32 && code < 127) || (code > 159 && code !== 0xfffd)) printable += 1;
  }
  return total > 0 && printable / total >= 0.9;
}

/**
 * The text hidden in base64 inside `text`: every run of 16 or more standard or
 * URL-safe base64 characters (padding included) is decoded, and kept when the
 * bytes are mostly printable. Binary data, such as a hash, is skipped. Base64
 * inside decoded text is decoded too, a few levels deep.
 */
export function base64Texts(text: string, depth = 1): string[] {
  const decoded: string[] = [];
  for (const match of text.matchAll(BASE64_RUN)) {
    if (match[0].length < MIN_BASE64_LENGTH) continue;
    const body = match[0].replace(/=+$/, '');
    // One leftover character cannot come from any number of bytes.
    if (body.length % 4 === 1) continue;
    const inner = Buffer.from(body, 'base64').toString('utf8');
    if (!isMostlyText(inner)) continue;
    decoded.push(inner);
    if (depth < MAX_BASE64_DEPTH) decoded.push(...base64Texts(inner, depth + 1));
  }
  return decoded;
}

/**
 * True when `text` holds `value`. A value that is a phone number, written
 * with at least {@link MIN_SUBSTRING_LENGTH} digits, is found by its digits
 * alone: `+44 7700 900123` matches `447700900123`, with or without the plus.
 */
function holds(text: string, value: string): boolean {
  if (value === '') return false;
  const forms = [value, value.replace(/^\+/, '')];
  if (forms.some((form) => form !== '' && text.includes(form))) return true;
  const digits = value.replace(/\D/g, '');
  if (digits.length < MIN_SUBSTRING_LENGTH || !/^\+?[\d\s().-]+$/.test(value)) return false;
  const spelled = [...digits].join(PHONE_SEPARATORS);
  return new RegExp(`(?<!\\d)${spelled}(?!\\d)`).test(text);
}

/** Name each of `secrets` in `text`, and an access-token-shaped string, each followed by `how`. */
function namedIn(text: string, secrets: Readonly<Record<string, string>>, how: string): string[] {
  const found: string[] = [];
  for (const [name, value] of Object.entries(secrets)) {
    if (holds(text, value)) found.push(`${name}${how}`);
  }
  if (new RegExp(ACCESS_TOKEN_PATTERN.source).test(text)) {
    found.push(`an access-token-shaped string${how}`);
  }
  return found;
}

/** Name a 32-hex-digit string, or a phone-number-shaped run that is not a placeholder, in `text`. */
function shapesIn(text: string): string[] {
  const found: string[] = [];
  if (SECRET_SHAPE.test(text)) found.push('a 32-hex-digit string');
  const numbers = [...text.matchAll(PHONE_SHAPE), ...text.matchAll(SPACED_PHONE_SHAPE)];
  if (numbers.some((match) => !isPlaceholder(match[0].replace(/\D/g, '')))) {
    found.push('a phone-number-shaped value');
  }
  return found;
}

/**
 * Name every private value found in `text`: each given secret (a phone
 * number by its digits, however it is spaced, and with or without its `+`),
 * and anything shaped like a Meta access token. Text hidden in base64 is
 * searched the same way, plus for a 32-hex-digit string and a phone-number-shaped
 * run that is not a placeholder; those findings end in `in base64`. Reports
 * names only, never the values.
 */
export function findSecrets(text: string, secrets: Readonly<Record<string, string>>): string[] {
  const found = namedIn(text, secrets, '');
  for (const decoded of base64Texts(text)) {
    found.push(
      ...namedIn(decoded, secrets, ' in base64'),
      ...shapesIn(decoded).map((what) => `${what} in base64`),
    );
  }
  return [...new Set(found)];
}

/** The `MYNA_LIVE_*` variables that are set, by name. */
export function liveVariables(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[0].startsWith('MYNA_LIVE_') && Boolean(entry[1]),
    ),
  );
}
