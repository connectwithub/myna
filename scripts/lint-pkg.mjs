#!/usr/bin/env node
// Checks the shape of every published package with publint and Are the Types Wrong?
// (attw). Run `pnpm build` first: both tools pack each package and read its dist/.
//
// These packages are ESM-only, so attw is run with its `esm-only` profile. The profile
// ignores exactly two resolutions and nothing else:
//   - node10: the legacy resolver does not read `exports`, so it cannot find any entry point
//   - node16-cjs: `require()` of an ES module, which Node 22 supports but attw still flags
// A problem in any other resolution (node16-esm or bundler) still fails the run, and so
// does any publint finding, warnings included.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = (name) =>
  join(root, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);
const packages = ['cloud-api', 'webhooks', 'campaigns', 'mcp'];

let failures = 0;
for (const dir of packages) {
  const cwd = join(root, 'packages', dir);
  const { name } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  if (!existsSync(join(cwd, 'dist'))) {
    console.error(`${name}: packages/${dir}/dist is missing; run pnpm build first`);
    failures++;
    continue;
  }
  for (const [tool, args] of [
    ['publint', ['--strict']],
    ['attw', ['--pack', '--profile', 'esm-only']],
  ]) {
    console.log(`\n> ${name}: ${tool} ${args.join(' ')}`);
    const result = spawnSync(bin(tool), args, { cwd, stdio: 'inherit' });
    if (result.status !== 0) {
      console.error(
        `${name}: ${tool} failed (${result.error?.message ?? `exit ${result.status}`})`,
      );
      failures++;
    }
  }
}

if (failures > 0) {
  console.error(`\nlint:pkg: ${failures} check(s) failed`);
  process.exit(1);
}
console.log(`\nlint:pkg: ${packages.length} packages passed publint and attw`);
