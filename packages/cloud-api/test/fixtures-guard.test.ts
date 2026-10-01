import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIXTURES_DIR, findSecrets, listFixtureFiles, liveVariables } from './support/fixtures.js';

// Recorded fixtures are committed, so none may hold a live credential, id or
// recipient, or anything shaped like an access token.
describe('recorded fixtures', () => {
  it('hold no live value and no access token', () => {
    const secrets = liveVariables();
    const leaks = listFixtureFiles().flatMap((file) =>
      findSecrets(readFileSync(join(FIXTURES_DIR, file), 'utf8'), secrets).map(
        (what) => `${file}: ${what}`,
      ),
    );
    expect(leaks).toEqual([]);
  });
});
