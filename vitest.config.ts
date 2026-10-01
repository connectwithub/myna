import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** A path inside the cloud-api sources, so tests of other packages need no build. */
const cloudApiSource = (path: string) =>
  fileURLToPath(new URL(`./packages/cloud-api/src/${path}`, import.meta.url));

/** A path inside the webhooks sources, likewise. */
const campaignsSource = (p: string) =>
  fileURLToPath(new URL(`./packages/campaigns/src/${p}`, import.meta.url));
const webhooksSource = (path: string) =>
  fileURLToPath(new URL(`./packages/webhooks/src/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@mynakit\/cloud-api\/testing$/, replacement: cloudApiSource('testing/index.ts') },
      { find: /^@mynakit\/cloud-api$/, replacement: cloudApiSource('index.ts') },
      {
        find: /^@mynakit\/webhooks\/simulator$/,
        replacement: webhooksSource('simulator/index.ts'),
      },
      { find: /^@mynakit\/webhooks$/, replacement: webhooksSource('index.ts') },
      { find: /^@mynakit\/campaigns$/, replacement: campaignsSource('index.ts') },
    ],
  },
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts', 'examples/*/test/**/*.test.ts'],
          exclude: ['**/*.live.test.ts'],
        },
      },
      {
        test: {
          name: 'live',
          include: ['packages/*/test/**/*.live.test.ts', 'examples/*/test/**/*.live.test.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**'],
    },
  },
});
