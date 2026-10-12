import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { type LiveEnv, PUBLIC_LIVE_VARIABLES } from './live-env.js';
import { ACCESS_TOKEN_PATTERN, scrub } from './scrub.js';

/** `packages/cloud-api/test/fixtures/`. */
export const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

const FixtureSchema = z.object({
  meta: z.object({
    method: z.enum(['GET', 'POST', 'DELETE']),
    /** Graph path with placeholders, e.g. `/{phone-number-id}/messages`. */
    endpoint: z.string().startsWith('/'),
    /** Graph API version of the recording, e.g. `v25.0`. */
    graphVersion: z.string().regex(/^v\d+\.\d+$/),
    /** Name of the exported schema the body parses with, e.g. `SendMessageResponseSchema`. */
    schema: z.string().min(1),
    /** Day of the recording, `YYYY-MM-DD`. */
    recordedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /**
     * For an error response: the class Myna must turn it into, e.g. `AuthError`.
     * Checked by the fixtures contract test.
     */
    errorClass: z.string().min(1).optional(),
  }),
  status: z.number().int(),
  body: z.unknown(),
});

/** A recorded Graph API response, scrubbed of private values. */
export type Fixture = z.output<typeof FixtureSchema>;

export interface LoadedFixture extends Fixture {
  /** Path below the fixtures directory, e.g. `media/upload.json`. */
  file: string;
}

/** Every `.json` file below `root`, as sorted paths relative to it. Empty when `root` is missing. */
export function listFixtureFiles(root: string = FIXTURES_DIR): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.split(sep).join('/'))
    .sort();
}

/** Read and check every fixture below `root`. A malformed file throws, naming the file. */
export function loadFixtures(root: string = FIXTURES_DIR): LoadedFixture[] {
  return listFixtureFiles(root).map((file) => {
    const result = FixtureSchema.safeParse(JSON.parse(readFileSync(join(root, file), 'utf8')));
    if (!result.success) {
      throw new Error(`Fixture ${file} is malformed: ${z.prettifyError(result.error)}`);
    }
    return { ...result.data, file };
  });
}

/**
 * Scrub a recorded response and write it to `<root>/<file>`, but only when the
 * live settings say to record. Returns the path written, or `undefined` when
 * recording is off. Refuses a path outside `root` or not ending in `.json`, and
 * refuses to write if anything private survived scrubbing.
 */
export function writeFixture(
  file: string,
  fixture: Fixture,
  live: LiveEnv,
  root: string = FIXTURES_DIR,
): string | undefined {
  if (!live.record) return undefined;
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

  const scrubbed = scrub(FixtureSchema.parse(fixture), live);
  const text = `${JSON.stringify(scrubbed, null, 2)}\n`;
  const leaks = findSecrets(text, liveSecrets(live));
  if (leaks.length > 0) {
    throw new Error(`Refusing to write ${file}: it still holds ${leaks.join(', ')}`);
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  return target;
}

/**
 * Name every private value found in `text`: each given secret (and a phone
 * number's digits without its `+`), and anything shaped like a Meta access
 * token. Reports names only, never the values.
 */
export function findSecrets(text: string, secrets: Readonly<Record<string, string>>): string[] {
  const found: string[] = [];
  for (const [name, value] of Object.entries(secrets)) {
    const forms = new Set([value, value.replace(/^\+/, '')]);
    if ([...forms].some((form) => form !== '' && text.includes(form))) found.push(name);
  }
  if (new RegExp(ACCESS_TOKEN_PATTERN.source).test(text))
    found.push('an access-token-shaped string');
  return found;
}

/**
 * The `MYNA_LIVE_*` variables that are set, by name, leaving out the ones that
 * hold no private value (the template name and language).
 */
export function liveVariables(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        entry[0].startsWith('MYNA_LIVE_') &&
        Boolean(entry[1]) &&
        !PUBLIC_LIVE_VARIABLES.includes(entry[0]),
    ),
  );
}

function liveSecrets(live: LiveEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries({
      accessToken: live.accessToken,
      phoneNumberId: live.phoneNumberId,
      businessAccountId: live.businessAccountId ?? '',
      to: live.to,
      toUserId: live.toUserId ?? '',
      unlistedTo: live.unlistedTo ?? '',
    }).filter(([, value]) => value !== ''),
  );
}
