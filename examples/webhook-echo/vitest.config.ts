import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** A path inside the sources of a package of this repository, so the test needs no build. */
const source = (path: string) => fileURLToPath(new URL(`../../packages/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@mynakit\/cloud-api\/testing$/,
        replacement: source('cloud-api/src/testing/index.ts'),
      },
      { find: /^@mynakit\/cloud-api$/, replacement: source('cloud-api/src/index.ts') },
      {
        find: /^@mynakit\/webhooks\/simulator$/,
        replacement: source('webhooks/src/simulator/index.ts'),
      },
      { find: /^@mynakit\/webhooks$/, replacement: source('webhooks/src/index.ts') },
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
  },
});
