import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: { index: 'src/index.ts', 'simulator/index': 'src/simulator/index.ts' },
    format: ['esm'],
    target: 'node22',
    dts: false,
    sourcemap: true,
    // The CLI build below writes into the same folder at the same time.
    clean: ['!cli.js', '!cli.js.map'],
  },
  {
    entry: { cli: 'src/cli/main.ts' },
    format: ['esm'],
    target: 'node22',
    dts: false,
    sourcemap: true,
    clean: false,
    banner: { js: '#!/usr/bin/env node' },
  },
]);
