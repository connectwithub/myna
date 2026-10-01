import { readFileSync } from 'node:fs';

/**
 * The package version from `package.json`. This module sits one level below the
 * package root both as source (`src/`) and once bundled (`dist/`), so the same
 * relative URL finds the manifest in both.
 */
export const PACKAGE_VERSION: string = readVersion();

function readVersion(): string {
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version?: unknown };
  return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
}
