import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as mcpClient from '@modelcontextprotocol/client';
import * as mcpServer from '@modelcontextprotocol/server';
import * as mcpServerStdio from '@modelcontextprotocol/server/stdio';
import * as cloudApi from '@mynakit/cloud-api';
import * as webhooks from '@mynakit/webhooks';
import * as simulator from '@mynakit/webhooks/simulator';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CATALOG } from '../src/catalog.js';
import { CONFIG_SETTINGS, resolveMynaMcpConfig } from '../src/config.js';
import * as mcp from '../src/index.js';
import {
  MYNA_MCP_DEFAULTS,
  PROMPT_NAMES,
  RESOURCE_URIS,
  TOOL_NAMES,
  TOOLSETS,
} from '../src/index.js';
import { HINTS } from '../src/registry.js';
import { TOOL_ERROR_KINDS } from '../src/results.js';
import { DOCTOR_CHECK_IDS } from '../src/tools/doctor.js';
import { type Harness, startHarness } from './support/harness.js';
import { startWebhookTarget, type WebhookTarget } from './support/webhook-target.js';

// Every TypeScript example in the README runs here, exactly as written, in dry
// run, and type-checks against the package source. The tables in the README are
// checked against the code they describe, so a rename or a new tool cannot leave
// the documentation behind.
//
// Conventions for README examples:
// - Mark each ```ts block with an `<!-- example: name -->` comment on the line
//   before it. An unmarked ```ts block fails this test, and every example needs
//   a check below.
// - A block runs as the body of an async function, so top-level `await` works.
//   It is transpiled to CommonJS, and its imports resolve as follows:
//   `@mynakit/mcp` to this package's source, `@mynakit/cloud-api`,
//   `@mynakit/webhooks` and `@mynakit/webhooks/simulator` to the sources of this
//   repository, `@modelcontextprotocol/client`, `/server` and `/server/stdio` to
//   the installed SDK, and any `node:` module to the real one.
// - `process.env.MYNA_APP_SECRET` and `MYNA_MCP_HTTP_TOKEN` hold test values and
//   `MYNA_MCP_DRY_RUN` is `1`. Every server an example creates is closed afterwards.
// - Mark each ```json block with `<!-- client-config: name -->`: it is a client
//   configuration, and its servers' arguments and variables are checked.
// - Mark the transcript of the sixty-seconds section with
//   `<!-- transcript: name -->`: each `> tool {arguments}` line is run against a
//   dry-run server, and the JSON on the lines below it is compared with the result.
// - `console` output is collected, not printed.

const README = fileURLToPath(new URL('../README.md', import.meta.url));
const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url));

interface Block {
  name: string;
  code: string;
}

const EXAMPLE = /<!--\s*example:\s*([\w-]+)\s*-->\r?\n```ts\r?\n([\s\S]*?)\r?\n```/g;
const CLIENT_CONFIG = /<!--\s*client-config:\s*([\w-]+)\s*-->\r?\n```json\r?\n([\s\S]*?)\r?\n```/g;
const TRANSCRIPT = /<!--\s*transcript:\s*([\w-]+)\s*-->\r?\n```text\r?\n([\s\S]*?)\r?\n```/g;

function readBlocks(markdown: string, pattern: RegExp): Block[] {
  return [...markdown.matchAll(pattern)].map(([, name = '', code = '']) => ({ name, code }));
}

const markdown = readFileSync(README, 'utf8');
const examples = readBlocks(markdown, EXAMPLE);
const configs = readBlocks(markdown, CLIENT_CONFIG);
const transcripts = readBlocks(markdown, TRANSCRIPT);

// ---------------------------------------------------------------------------
// Running one example
// ---------------------------------------------------------------------------

type AsyncFunctionConstructor = new (
  ...parameters: string[]
) => (...args: unknown[]) => Promise<unknown>;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as AsyncFunctionConstructor;
const nodeRequire = createRequire(import.meta.url);

const APP_SECRET = 'readme-example-app-secret';
const HTTP_TOKEN = 'readme-example-http-token-0123456789abcdef';

function transpile(example: Block): string {
  const output = ts.transpileModule(example.code, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      esModuleInterop: true,
    },
    fileName: `${example.name}.ts`,
    reportDiagnostics: true,
  });
  const problems = (output.diagnostics ?? []).map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  );
  if (problems.length > 0) throw new Error(`${example.name}: ${problems.join('; ')}`);
  return output.outputText;
}

const formatValue = (value: unknown): string =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));

/** Run a block as the body of an async function, and return its console output. */
async function runExample(example: Block): Promise<string[]> {
  const output: string[] = [];
  const created: mcp.MynaMcpServer[] = [];

  // Every server an example makes is closed afterwards, even when the example fails.
  const createMynaMcpServer: typeof mcp.createMynaMcpServer = async (options) => {
    const server = await mcp.createMynaMcpServer(options);
    created.push(server);
    return server;
  };
  const modules: Record<string, unknown> = {
    '@mynakit/mcp': { ...mcp, createMynaMcpServer },
    '@mynakit/cloud-api': cloudApi,
    '@mynakit/webhooks': webhooks,
    '@mynakit/webhooks/simulator': simulator,
    '@modelcontextprotocol/client': mcpClient,
    '@modelcontextprotocol/server': mcpServer,
    '@modelcontextprotocol/server/stdio': mcpServerStdio,
  };
  const require = (moduleName: string) => {
    if (moduleName in modules) return modules[moduleName];
    if (moduleName.startsWith('node:')) return nodeRequire(moduleName);
    throw new Error(`README examples cannot import ${moduleName}`);
  };
  const log = (...values: unknown[]) => {
    output.push(values.map(formatValue).join(' '));
  };

  try {
    const run = new AsyncFunction('require', 'exports', 'console', transpile(example));
    await run(require, {}, { log, error: log, warn: log, info: log });
  } finally {
    await Promise.allSettled(created.map((server) => server.close()));
  }
  return output;
}

/** What each example must have printed. */
const OUTPUT: Readonly<Record<string, (output: ReadonlyArray<string>) => void>> = {
  embedding(output) {
    expect(output).toHaveLength(5);
    expect(output[0]).toBe('modern');
    expect(output[1]).toBe('true');
    expect(output[2]).toMatch(/^wamid\..+ 1$/);
    expect(output[3]).toBe('true recipient_not_allowed');
    expect(output[4]).toBe('1');
  },
  recipient(output) {
    expect(output).toEqual(['US.abc123 US.abc123 undefined', 'true 131062', 'true 1']);
  },
  'resolve-config'(output) {
    expect(output).toEqual([
      'serve stdio',
      'env flag',
      'dry_run {"enabled":true,"size":1}',
      'messages,account',
    ]);
  },
  'simulate-loop'(output) {
    // Three webhooks for one send, and the endpoint folded them to read.
    expect(output).toEqual(['3 read']);
  },
  http(output) {
    expect(output).toEqual(['true true']);
  },
};

// ---------------------------------------------------------------------------
// Type-checking
// ---------------------------------------------------------------------------

/**
 * Type-check every example against the package source with the package's
 * compiler options. Each example becomes an in-memory module next to this file.
 */
function typeErrors(blocks: ReadonlyArray<Block>): string[] {
  const config = ts.getParsedCommandLineOfConfigFile(
    `${PACKAGE_DIR}tsconfig.json`,
    { noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!config) throw new Error('Cannot read tsconfig.json');

  const sources = new Map<string, string>(
    blocks.map((block) => {
      const code = block.code.replaceAll("'@mynakit/mcp'", "'../src/index.js'");
      return [`${PACKAGE_DIR}test/readme-${block.name}.mts`, `${code}\nexport {};\n`] as const;
    }),
  );

  const host = ts.createCompilerHost(config.options);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (file) => sources.has(file) || fileExists.call(host, file);
  host.readFile = (file) => sources.get(file) ?? readFile.call(host, file);
  host.getSourceFile = (file, language, ...rest) => {
    const text = sources.get(file);
    return text === undefined
      ? getSourceFile.call(host, file, language, ...rest)
      : ts.createSourceFile(file, text, language);
  };

  const program = ts.createProgram([...sources.keys()], config.options, host);
  const diagnostics = [
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...[...sources.keys()].flatMap((file) => {
      const source = program.getSourceFile(file);
      return source
        ? [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
        : [];
    }),
  ];
  return diagnostics.map((d) => {
    const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
    if (!d.file || d.start === undefined) return message;
    const { line } = d.file.getLineAndCharacterOfPosition(d.start);
    return `${d.file.fileName.slice(PACKAGE_DIR.length)}:${line + 1}: ${message}`;
  });
}

// ---------------------------------------------------------------------------
// Reading the README
// ---------------------------------------------------------------------------

const headingLevel = (line: string): number => /^(#{1,6}) /.exec(line)?.[1]?.length ?? 0;

/** The lines under a heading, up to the next heading of the same level or higher. Fences are skipped. */
function under(heading: string): string[] {
  const lines = markdown.split(/\r?\n/);
  let fenced = false;
  const headings: Array<{ index: number; level: number; text: string }> = [];
  lines.forEach((line, index) => {
    if (line.startsWith('```')) fenced = !fenced;
    const level = fenced ? 0 : headingLevel(line);
    if (level > 0) headings.push({ index, level, text: line });
  });
  const start = headings.findIndex((h) => h.text === heading);
  if (start === -1) throw new Error(`README has no "${heading}" heading`);
  const own = headings[start];
  const next = headings.slice(start + 1).find((h) => (own ? h.level <= own.level : true));
  return lines.slice((own?.index ?? 0) + 1, next?.index);
}

/** The cells of a table row. */
const cells = (line: string): string[] =>
  line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());

/** The body rows of the first table in `lines` whose first header cell is `firstHeader`. */
function tableRows(lines: ReadonlyArray<string>, firstHeader: string): string[][] {
  const start = lines.findIndex(
    (line, i) =>
      line.startsWith('|') &&
      cells(line)[0] === firstHeader &&
      /^\|[-| ]+\|$/.test(lines[i + 1] ?? ''),
  );
  if (start === -1) throw new Error(`No table with a "${firstHeader}" column`);
  const rows: string[][] = [];
  for (let i = start + 2; i < lines.length && (lines[i] ?? '').startsWith('|'); i += 1) {
    rows.push(cells(lines[i] ?? ''));
  }
  return rows;
}

/** A cell without its code formatting. */
const plain = (cell: string | undefined): string => (cell ?? '').replaceAll('`', '');

/** The code spans in a cell. */
const spans = (cell: string | undefined): string[] =>
  [...(cell ?? '').matchAll(/`([^`]+)`/g)].map(([, text = '']) => text);

// ---------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------

describe('README examples', () => {
  beforeAll(() => {
    vi.stubEnv('MYNA_APP_SECRET', APP_SECRET);
    vi.stubEnv('MYNA_MCP_HTTP_TOKEN', HTTP_TOKEN);
    vi.stubEnv('MYNA_MCP_DRY_RUN', '1');
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('marks every TypeScript block, each under its own name', () => {
    expect(examples.length).toBeGreaterThan(0);
    expect(examples).toHaveLength((markdown.match(/^```ts$/gm) ?? []).length);
    expect(new Set(examples.map((e) => e.name)).size).toBe(examples.length);
  });

  it('has a check for every example, and none without one', () => {
    expect(Object.keys(OUTPUT).sort()).toEqual(examples.map((e) => e.name).sort());
  });

  it.each(examples.map((example) => [example.name, example] as const))(
    'runs the %s example in dry run',
    { timeout: 30_000 },
    async (name, example) => {
      const output = await runExample(example);
      OUTPUT[name]?.(output);
    },
  );

  it('type-checks every example against the package', { timeout: 60_000 }, () => {
    expect(typeErrors(examples)).toEqual([]);
  });

  it('holds no access token, not even a made-up one, in an example', () => {
    for (const example of examples) {
      expect(example.code, example.name).not.toMatch(/EAA[A-Za-z0-9]{20,}/);
    }
  });
});

describe('README client configurations', () => {
  const knownVariables = new Set(
    CONFIG_SETTINGS.flatMap((setting) => (setting.env === undefined ? [] : [setting.env])),
  );
  const secretVariables = new Set(
    CONFIG_SETTINGS.flatMap((setting) =>
      setting.secret && setting.env !== undefined ? [setting.env] : [],
    ),
  );

  interface ServerEntry {
    command?: unknown;
    args?: unknown;
    env?: unknown;
  }
  const serversOf = (config: Block): Array<[string, ServerEntry]> => {
    const parsed = JSON.parse(config.code) as { mcpServers?: Record<string, ServerEntry> };
    return Object.entries(parsed.mcpServers ?? {});
  };

  it('marks every JSON block as a client configuration', () => {
    expect(configs.length).toBeGreaterThan(0);
    expect(configs).toHaveLength((markdown.match(/^```json$/gm) ?? []).length);
    expect(new Set(configs.map((c) => c.name)).size).toBe(configs.length);
    expect(configs.map((c) => c.name)).toEqual(expect.arrayContaining(['dry-run', 'live']));
  });

  it.each(configs.map((config) => [config.name, config] as const))(
    'the %s configuration starts myna-mcp with arguments and variables the CLI accepts',
    (_name, config) => {
      const servers = serversOf(config);
      expect(servers.length).toBeGreaterThan(0);
      for (const [serverName, entry] of servers) {
        expect(entry.command, serverName).toBe('myna-mcp');
        const args = (entry.args ?? []) as string[];
        const env = (entry.env ?? {}) as Record<string, string>;
        expect(Array.isArray(args)).toBe(true);
        for (const variable of Object.keys(env)) {
          expect(knownVariables.has(variable), `${variable} is a setting`).toBe(true);
        }
        const resolved = resolveMynaMcpConfig({ env, argv: args });
        expect(resolved.command).toBe('serve');
        expect(resolved.warnings).toEqual([]);
      }
    },
  );

  it.each(configs.map((config) => [config.name, config] as const))(
    'the %s configuration holds placeholders in place of secrets',
    (_name, config) => {
      for (const [, entry] of serversOf(config)) {
        for (const [variable, value] of Object.entries(
          (entry.env ?? {}) as Record<string, string>,
        )) {
          expect(value, variable).not.toMatch(/EAA[A-Za-z0-9]{20,}/);
          if (secretVariables.has(variable)) expect(value, variable).toMatch(/^<[^<>]+>$/);
        }
      }
    },
  );

  it('turns the dry run on in the dry-run configuration, and leaves it off in the live one', () => {
    const optionsOf = (name: string) => {
      const config = configs.find((c) => c.name === name);
      const [, entry] = serversOf(config ?? { name, code: '{}' })[0] ?? ['', {}];
      return resolveMynaMcpConfig({
        env: (entry.env ?? {}) as Record<string, string>,
        argv: (entry.args ?? []) as string[],
      }).options;
    };
    expect(optionsOf('dry-run').dryRun).toBe(true);
    expect(optionsOf('live').dryRun).toBe(false);
    expect(optionsOf('live').allowedRecipients?.length).toBeGreaterThan(0);
  });
});

describe('README sixty-seconds transcript', () => {
  const transcript = transcripts.find((t) => t.name === 'sixty-seconds');

  interface Call {
    tool: string;
    args: Record<string, unknown>;
    expected: unknown;
  }

  const dryRunEntry = (): ServerEntryLike => {
    const config = configs.find((c) => c.name === 'dry-run');
    const parsed = JSON.parse(config?.code ?? '{}') as {
      mcpServers?: Record<string, ServerEntryLike>;
    };
    return Object.values(parsed.mcpServers ?? {})[0] ?? {};
  };
  interface ServerEntryLike {
    env?: Record<string, string>;
    args?: string[];
  }

  /** `> tool {arguments}` and the JSON result below it, when the result is JSON. */
  function parseTranscript(text: string, urlInReadme: string, urlHere: string): Call[] {
    const calls: Call[] = [];
    let current: { tool: string; args: string; result: string[] } | undefined;
    const flush = () => {
      if (!current) return;
      let expected: unknown;
      try {
        expected = JSON.parse(current.result.join('\n').replaceAll(urlInReadme, urlHere));
      } catch {
        expected = undefined; // a result cut with … is not JSON, and is not compared
      }
      calls.push({
        tool: current.tool,
        args: current.args === '' ? {} : (JSON.parse(current.args) as Record<string, unknown>),
        expected,
      });
    };
    for (const line of text.split(/\r?\n/)) {
      const call = /^> (\w+)(?: (.*))?$/.exec(line);
      if (call) {
        flush();
        current = { tool: call[1] ?? '', args: call[2] ?? '', result: [] };
      } else if (current && line.trim() !== '') {
        current.result.push(line);
      }
    }
    flush();
    return calls;
  }

  /** True when `actual` holds everything `expected` says; a string ending in … matches by prefix. */
  function holds(expected: unknown, actual: unknown): boolean {
    if (typeof expected === 'string' && expected.endsWith('…')) {
      return typeof actual === 'string' && actual.startsWith(expected.slice(0, -1));
    }
    if (Array.isArray(expected)) return Array.isArray(actual);
    if (typeof expected === 'object' && expected !== null) {
      if (typeof actual !== 'object' || actual === null) return false;
      return Object.entries(expected).every(([key, value]) =>
        holds(value, (actual as Record<string, unknown>)[key]),
      );
    }
    return expected === actual;
  }

  let target: WebhookTarget;
  let harness: Harness;
  let calls: Call[] = [];

  beforeAll(async () => {
    const entry = dryRunEntry();
    const resolved = resolveMynaMcpConfig({ env: entry.env ?? {}, argv: entry.args ?? [] });
    target = await startWebhookTarget({ appSecret: resolved.options.appSecret ?? '' });
    harness = await startHarness({ server: { ...resolved.options, webhookUrl: target.url } });
    calls = parseTranscript(
      transcript?.code ?? '',
      entry.env?.MYNA_MCP_WEBHOOK_URL ?? '',
      target.url,
    );
  });
  afterAll(async () => {
    await harness?.close();
    await target?.close();
  });

  it('is there, and calls tools the server has', () => {
    expect(transcript).toBeDefined();
    expect(calls.map((call) => call.tool)).toEqual(['doctor', 'send_text', 'simulate_event']);
    for (const call of calls) expect(TOOL_NAMES as ReadonlyArray<string>).toContain(call.tool);
  });

  it.each(['doctor', 'send_text', 'simulate_event'])(
    'shows what %s returns',
    { timeout: 30_000 },
    async (tool) => {
      const call = calls.find((c) => c.tool === tool);
      if (!call) throw new Error(`The transcript has no ${tool} call`);
      const outcome = await harness.call(call.tool, call.args);
      expect(outcome.isError, outcome.summary).toBe(false);
      expect(outcome.structured?.mode).toBe('dry_run');
      expect(outcome.summary.startsWith('[dry run]')).toBe(true);
      if (call.expected !== undefined) expect(holds(call.expected, outcome.structured)).toBe(true);
      if (tool === 'doctor') expect(outcome.structured?.ok).toBe(true);
      if (tool === 'send_text') {
        expect(harness.graph.accepted.map((message) => message.id)).toContain(
          outcome.structured?.messageId,
        );
      }
      if (tool === 'simulate_event') {
        expect(target.events.map((event) => event.name)).toContain(call.args.event);
      }
    },
  );
});

describe('README tables', () => {
  it('has every section', () => {
    for (const heading of [
      '## Sixty seconds',
      '## Configuration',
      '## Tools',
      '### doctor',
      '### messages',
      '### media',
      '### templates',
      '### account',
      '### simulator',
      '## Resources',
      '## Prompts',
      '## Results and errors',
      '## Safety',
      '## Simulating webhooks',
      '## Troubleshooting',
      '## Embedding',
      '## Transports',
      '### stdio',
      '### HTTP mode',
      '## Not yet',
    ]) {
      expect(() => under(heading), heading).not.toThrow();
    }
  });

  it('lists the configuration of CONFIG_SETTINGS, row for row', () => {
    const rows = tableRows(under('## Configuration'), 'Variable');
    expect(rows).toHaveLength(CONFIG_SETTINGS.length);
    CONFIG_SETTINGS.forEach((setting, index) => {
      const [variable, flag, defaultText, meaning] = (rows[index] ?? []).map(plain);
      expect(variable, setting.key).toBe(setting.env ?? '—');
      expect(flag, setting.key).toBe(
        setting.flag === undefined
          ? '—'
          : `${setting.flag}${setting.value === undefined ? '' : ` ${setting.value}`}`,
      );
      expect(defaultText, setting.key).toBe(setting.defaultText);
      expect(meaning, setting.key).toBe(setting.description);
    });
  });

  it('names no flag for a secret', () => {
    const rows = tableRows(under('## Configuration'), 'Variable');
    CONFIG_SETTINGS.forEach((setting, index) => {
      if (setting.secret) expect(plain(rows[index]?.[1]), setting.key).toBe('—');
    });
  });

  it('describes the hint profiles of the registry', () => {
    const rows = tableRows(under('## Tools'), 'Profile');
    expect(rows.map((row) => plain(row[0]))).toEqual(Object.keys(HINTS));
    for (const row of rows) {
      const hints = HINTS[plain(row[0]) as keyof typeof HINTS];
      expect(row.slice(1).map(plain)).toEqual([
        String(hints.readOnlyHint),
        String(hints.destructiveHint),
        String(hints.idempotentHint),
        String(hints.openWorldHint),
      ]);
    }
  });

  const profileOf = new Map(DEFAULT_CATALOG.tools.map((tool) => [tool.name, tool.hints] as const));
  const groups: Array<[string, ReadonlyArray<string>]> = [
    ['doctor', ['doctor']],
    ...Object.entries(TOOLSETS).map(([toolset, names]): [string, ReadonlyArray<string>] => [
      toolset,
      names,
    ]),
  ];

  it.each(groups)(
    'lists exactly the tools of %s, with the hints of the catalog',
    (group, names) => {
      const rows = tableRows(under(`### ${group}`), 'Tool');
      expect(rows.map((row) => plain(row[0]))).toEqual(names);
      for (const row of rows) {
        const name = plain(row[0]);
        expect(plain(row[2]), name).toBe(profileOf.get(name as mcp.ToolName));
        expect(row[1], name).not.toBe('');
        expect(row[3], name).not.toBe('');
      }
    },
  );

  it('lists every tool once, in the order of TOOL_NAMES', () => {
    const listed = groups.flatMap(([group]) =>
      tableRows(under(`### ${group}`), 'Tool').map((row) => plain(row[0])),
    );
    expect(listed).toEqual([...TOOL_NAMES]);
    expect([...profileOf.keys()].sort()).toEqual([...TOOL_NAMES].sort());
  });

  it('lists the five resources, in the order of RESOURCE_URIS', () => {
    const rows = tableRows(under('## Resources'), 'URI');
    expect(rows.map((row) => plain(row[0]))).toEqual([...RESOURCE_URIS]);
    for (const row of rows) expect(row[1]).not.toBe('');
    const templates = rows.find((row) => plain(row[0]) === 'myna://templates');
    expect(templates?.[2]).toMatch(/business account/);
  });

  it('lists the two prompts, in the order of PROMPT_NAMES, with their arguments', () => {
    const rows = tableRows(under('## Prompts'), 'Prompt');
    expect(rows.map((row) => plain(row[0]))).toEqual([...PROMPT_NAMES]);
    for (const row of rows) {
      const prompt = DEFAULT_CATALOG.prompts.find((p) => p.name === plain(row[0]));
      const shape = prompt?.args.shape ?? {};
      expect(spans(row[1]), plain(row[0])).toEqual(
        Object.entries(shape).map(([key, schema]) =>
          schema._zod.optin === 'optional' ? `${key}?` : key,
        ),
      );
    }
  });

  it('lists every error kind, in order', () => {
    const rows = tableRows(under('## Results and errors'), 'Kind');
    expect(rows.map((row) => plain(row[0]))).toEqual([...TOOL_ERROR_KINDS]);
    for (const row of rows) {
      expect(row[1]).not.toBe('');
      expect(['yes', 'no', "the error's own"]).toContain(row[2]);
    }
  });

  it('lists every check of doctor, in order', () => {
    const rows = tableRows(under('## Troubleshooting'), 'Check');
    expect(rows.map((row) => plain(row[0]))).toEqual([...DOCTOR_CHECK_IDS]);
  });

  it('explains the symptoms the troubleshooting table promises', () => {
    const rows = tableRows(under('## Troubleshooting'), 'You see');
    const text = rows.map((row) => row.join(' ')).join('\n');
    for (const symptom of ['190', '100', '33', '131030', '131047', '132001', 'delivery_unknown']) {
      expect(text, symptom).toContain(symptom);
    }
  });

  it('quotes the limits of MYNA_MCP_DEFAULTS', () => {
    const d = MYNA_MCP_DEFAULTS;
    const seconds = (ms: number) => `${ms / 1000} seconds`;
    const mebibytes = (bytes: number) => `${bytes / 1_048_576} MiB`;
    const spaced = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    for (const phrase of [
      `${d.maxSendsPerMinute} sends a minute`,
      `at most ${d.maxConcurrentCalls} Graph calls`,
      `gives each attempt ${seconds(d.graphTimeoutMs)}`,
      `waiting at most ${seconds(d.graphRetry.maxDelayMs)}`,
      `the ${seconds(d.toolTimeoutMs)} a tool may run`,
      `up to ${mebibytes(d.maxInlineBytes)} come back inline`,
      `at most ${mebibytes(d.httpMaxBodyBytes)} (413)`,
      `at most ${d.templatesResourceMaxItems}`,
      `at most ${d.replayMaxFiles} files`,
      `at most ${spaced(d.replayMaxDelayMs)}`,
      `closes within ${seconds(d.shutdownTimeoutMs)}`,
      `http://${d.httpHost}:${d.httpPort}${d.httpPath}`,
    ]) {
      expect(markdown, phrase).toContain(phrase);
    }
  });

  it('lists in Not yet only what the server does not do: it names none of its tools', () => {
    const notYet = under('## Not yet').join('\n');
    for (const name of TOOL_NAMES) expect(notYet, name).not.toContain(name);
  });
});
