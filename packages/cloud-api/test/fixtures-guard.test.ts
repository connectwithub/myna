import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FIXTURES_DIR, findSecrets, listFixtureFiles, liveVariables } from './support/fixtures.js';

/** `packages/cloud-api/test/documented/`: shapes written from Meta's documentation. */
const DOCUMENTED_DIR = fileURLToPath(new URL('./documented/', import.meta.url));

/** Every private value found in a file below `root`, as `file: what`. Names only, never values. */
function leaksBelow(root: string): string[] {
  const secrets = liveVariables();
  return listFixtureFiles(root).flatMap((file) =>
    findSecrets(readFileSync(join(root, file), 'utf8'), secrets).map((what) => `${file}: ${what}`),
  );
}

// Recorded fixtures are committed, so none may hold a live credential, id or
// recipient, or anything shaped like an access token.
describe('recorded fixtures', () => {
  it('hold no live value and no access token', () => {
    expect(leaksBelow(FIXTURES_DIR)).toEqual([]);
  });
});

// The same goes for fixtures written from the documentation.
describe('documented fixtures', () => {
  it('are there to be checked', () => {
    expect(listFixtureFiles(DOCUMENTED_DIR).length).toBeGreaterThan(0);
  });

  it('hold no live value and no access token', () => {
    expect(leaksBelow(DOCUMENTED_DIR)).toEqual([]);
  });
});
