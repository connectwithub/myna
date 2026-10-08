#!/usr/bin/env node
// Installs the four packages the way a user would, from the tarballs `pnpm pack` makes, and
// checks that they work: every entry point imports, the types resolve under NodeNext, and
// both commands start. Run `pnpm build` first; this script builds nothing.
//
// Everything happens in a temporary directory that is removed on success and on failure.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';

const packageDirs = ['cloud-api', 'webhooks', 'campaigns', 'mcp'];

/** Entry points a user can import, with runtime exports each must have. */
const entryPoints = [
  ['@mynakit/cloud-api', ['CloudApiClient', 'MessagesApi', 'classifyMetaError']],
  ['@mynakit/cloud-api/testing', ['startFakeGraphApi']],
  ['@mynakit/webhooks', ['WebhookRouter', 'verifySignature', 'toWebhookEvents']],
  [
    '@mynakit/webhooks/simulator',
    ['WebhookSimulator', 'loadRecordedWebhooks', 'SIMULATOR_DEFAULTS'],
  ],
  ['@mynakit/campaigns', ['CampaignRunner', 'MemoryCampaignStore', 'audienceFromArray']],
  ['@mynakit/mcp', ['createMynaMcpServer', 'resolveMynaMcpConfig', 'TOOL_NAMES']],
];

/** The installed commands, and the flag each documents for its help text. */
const commands = [
  ['myna-mcp', '--help'],
  ['myna-webhooks', '--help'],
];

/** A TypeScript file that imports a type from every entry point. */
const typeProbe = `import type { CloudApiClientOptions } from '@mynakit/cloud-api';
import type { FakeGraphApi } from '@mynakit/cloud-api/testing';
import type { WebhookEvent, WebhookRouterOptions } from '@mynakit/webhooks';
import type { SimulatorOptions } from '@mynakit/webhooks/simulator';
import type { Campaign, CampaignInput } from '@mynakit/campaigns';
import type { MynaMcpServerOptions, ToolName } from '@mynakit/mcp';

// A type that failed to resolve would be \`any\`, which assigns to everything. Each entry is
// \`never\` in that case, so the \`true\` below stops compiling.
type NotAny<T> = 0 extends 1 & T ? never : true;

export const resolved: [
  NotAny<CloudApiClientOptions>,
  NotAny<FakeGraphApi>,
  NotAny<WebhookEvent>,
  NotAny<WebhookRouterOptions>,
  NotAny<SimulatorOptions>,
  NotAny<Campaign>,
  NotAny<CampaignInput>,
  NotAny<MynaMcpServerOptions>,
  NotAny<ToolName>,
] = [true, true, true, true, true, true, true, true, true];
`;

/** Runs in the scratch project: imports each entry point and reports its missing exports. */
const importProbe = `const entries = JSON.parse(process.argv[2]);
const results = [];
for (const [specifier, names] of entries) {
  try {
    const mod = await import(specifier);
    results.push({ specifier, missing: names.filter((name) => !(name in mod)) });
  } catch (error) {
    results.push({ specifier, error: String(error?.stack ?? error) });
  }
}
console.log(JSON.stringify(results));
`;

let failures = 0;
const pass = (message) => console.log(`ok    ${message}`);
const fail = (message, detail) => {
  failures++;
  console.log(`FAIL  ${message}`);
  if (detail) {
    // The tail of a long output is where the error is.
    const lines = detail.trimEnd().split('\n');
    if (lines.length > 40) lines.splice(0, lines.length - 40, '...');
    for (const line of lines) console.log(`        ${line}`);
  }
};

/** A step that cannot be skipped: the checks after it need its result. */
class Abort extends Error {}

const output = (result) => `${result.stdout ?? ''}${result.stderr ?? ''}`;

function run(command, args, options) {
  return spawnSync(command, args, { encoding: 'utf8', ...options });
}

/** The command's env without the `npm_*` variables pnpm sets for scripts it runs. */
function cleanEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toLowerCase().startsWith('npm_')) env[key] = value;
  }
  return env;
}

const scratch = mkdtempSync(join(tmpdir(), 'myna-smoke-'));
const cleanup = () => rmSync(scratch, { recursive: true, force: true });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanup();
    process.exit(130);
  });
}

try {
  const tarballs = join(scratch, 'tarballs');
  const project = join(scratch, 'project');
  mkdirSync(tarballs);
  mkdirSync(project);

  // 1. Pack each package, as `pnpm publish` would: `workspace:` ranges become real ones.
  const packed = {};
  for (const dir of packageDirs) {
    const cwd = join(root, 'packages', dir);
    const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    if (!existsSync(join(cwd, 'dist'))) {
      fail(`pack ${manifest.name}`, `packages/${dir}/dist is missing; run pnpm build first`);
      throw new Abort();
    }
    const result = run('pnpm', ['pack', '--pack-destination', tarballs], {
      cwd,
      env: cleanEnv(),
      shell: isWindows,
    });
    const file = join(
      tarballs,
      `${manifest.name.slice(1).replace('/', '-')}-${manifest.version}.tgz`,
    );
    if (result.status !== 0 || !existsSync(file)) {
      fail(`pack ${manifest.name}`, output(result));
      throw new Abort();
    }
    packed[manifest.name] = file;
    pass(`pack ${manifest.name}`);
  }

  // 2. A scratch project that depends on the tarballs. The overrides make the packages' own
  // dependencies on each other resolve to the same tarballs instead of the registry.
  const specs = Object.fromEntries(
    Object.entries(packed).map(([name, file]) => [name, `file:${file}`]),
  );
  const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  writeFileSync(
    join(project, 'package.json'),
    `${JSON.stringify(
      {
        name: 'myna-smoke',
        private: true,
        type: 'module',
        dependencies: specs,
        devDependencies: { '@types/node': rootManifest.devDependencies['@types/node'] },
        overrides: specs,
      },
      null,
      2,
    )}\n`,
  );
  const install = run('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: project,
    env: cleanEnv(),
    shell: isWindows,
  });
  if (install.status !== 0) {
    fail('npm install', output(install));
    throw new Abort();
  }
  pass('npm install');

  // Every @mynakit package, including the ones other packages depend on, must have come from
  // a tarball. A copy from the registry would test something other than this checkout.
  const lock = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8'));
  const lockEntries = Object.entries(lock.packages ?? {}).filter(([path]) =>
    /(^|\/)node_modules\/@mynakit\/[^/]+$/.test(path),
  );
  const foreign = lockEntries.filter(
    ([, entry]) => !String(entry.resolved ?? '').startsWith('file:'),
  );
  if (lockEntries.length < packageDirs.length || foreign.length > 0) {
    fail(
      'packages come from the local tarballs',
      `found ${lockEntries.length} @mynakit entries in the lockfile; not from a tarball: ${
        foreign.map(([path]) => path).join(', ') || 'none'
      }`,
    );
  } else {
    pass(`packages come from the local tarballs (${lockEntries.length} lockfile entries)`);
  }

  // 3a. Every entry point imports from an ES module, as a user's code would.
  writeFileSync(join(project, 'check-imports.mjs'), importProbe);
  const imports = run('node', ['check-imports.mjs', JSON.stringify(entryPoints)], {
    cwd: project,
    env: cleanEnv(),
  });
  let importResults = [];
  try {
    importResults = JSON.parse(imports.stdout.trim().split('\n').at(-1));
  } catch {
    fail('import entry points', output(imports));
  }
  for (const [specifier, names] of entryPoints) {
    const result = importResults.find((entry) => entry.specifier === specifier);
    if (result === undefined) {
      if (importResults.length > 0) fail(`import ${specifier}`, 'no result');
    } else if (result.error !== undefined) {
      fail(`import ${specifier}`, result.error);
    } else if (result.missing.length > 0) {
      fail(`import ${specifier}`, `missing exports: ${result.missing.join(', ')}`);
    } else {
      pass(`import ${specifier} (${names.join(', ')})`);
    }
  }

  // 3b. The types resolve under NodeNext with the repo's own TypeScript.
  writeFileSync(join(project, 'check-types.ts'), typeProbe);
  const tsc = run(
    join(root, 'node_modules', '.bin', isWindows ? 'tsc.cmd' : 'tsc'),
    [
      '--noEmit',
      '--module',
      'nodenext',
      '--moduleResolution',
      'nodenext',
      '--strict',
      '--target',
      'es2022',
      '--types',
      'node',
      'check-types.ts',
    ],
    { cwd: project, env: cleanEnv(), shell: isWindows },
  );
  if (tsc.status === 0) pass('types resolve under tsc --module nodenext --strict');
  else fail('types resolve under tsc --module nodenext --strict', output(tsc));

  // 3c. The installed commands start and print their help.
  for (const [name, flag] of commands) {
    const path = join(project, 'node_modules', '.bin', isWindows ? `${name}.cmd` : name);
    const result = run(path, [flag], { cwd: project, env: cleanEnv(), shell: isWindows });
    if (result.status === 0 && result.stdout.includes(name)) pass(`${name} ${flag} exits 0`);
    else
      fail(`${name} ${flag}`, `exit ${result.status ?? result.error?.message}\n${output(result)}`);
  }
} catch (error) {
  if (!(error instanceof Abort)) {
    failures++;
    console.log(`FAIL  ${error?.stack ?? error}`);
  }
} finally {
  cleanup();
}

if (failures > 0) {
  console.error(`\nsmoke: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nsmoke: the packed packages install and work');
