import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cloudApi from '../src/index.js';
import * as testing from '../src/testing/index.js';
import { type FakeGraphApi, startFakeGraphApi } from '../src/testing/index.js';

// Every TypeScript example in the README runs here, exactly as written, against
// the fake Graph API, and type-checks against the package source.
//
// Conventions for README examples:
// - Mark each ```ts block with an `<!-- example: name -->` comment on the line
//   before it. An unmarked ```ts block fails this test.
// - A block runs as the body of an async function, so top-level `await` works.
//   It is transpiled to CommonJS, and its imports resolve as follows:
//   `@mynakit/cloud-api` and `@mynakit/cloud-api/testing` to this package's
//   source, and `node:fs/promises` to a stand-in whose `readFile` serves the
//   sample files in SAMPLE_FILES.
// - `process.env.WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` and
//   `WHATSAPP_BUSINESS_ACCOUNT_ID` hold the token and ids of a running fake, and
//   every `new CloudApiClient(…)` talks to that fake unless the block passes its
//   own `baseUrl`. So `new CloudApiClient({ accessToken, phoneNumberId })` in the
//   README needs no rewriting.
// - A block that uses `wa` without creating one gets the client the first
//   example creates, with the business account id as well.
// - `console` output is collected, not printed.

const README = fileURLToPath(new URL('../README.md', import.meta.url));
const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url));

interface Example {
  name: string;
  code: string;
}

const EXAMPLE = /<!--\s*example:\s*([\w-]+)\s*-->\r?\n```ts\r?\n([\s\S]*?)\r?\n```/g;

function readExamples(markdown: string): Example[] {
  return [...markdown.matchAll(EXAMPLE)].map(([, name = '', code = '']) => ({ name, code }));
}

/** A 1×1 PNG for examples that read `receipt.png`. */
const PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQ748GAAIKARokMEdxAAAAAElFTkSuQmCC',
    'base64',
  ),
);
const SAMPLE_FILES: Readonly<Record<string, Uint8Array>> = { 'receipt.png': PNG };

/** Whether the block makes its own client rather than using the shared `wa`. */
const createsClient = (code: string) => /\b(?:const|let|var)\s+wa\b/.test(code);

function transpile(example: Example): string {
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

type AsyncFunctionConstructor = new (
  ...parameters: string[]
) => (...args: unknown[]) => Promise<unknown>;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as AsyncFunctionConstructor;

/** What the example's `require` calls resolve to: the package, bound to the fake. */
function modulesFor(graph: FakeGraphApi): Record<string, unknown> {
  class CloudApiClient extends cloudApi.CloudApiClient {
    constructor(options: cloudApi.CloudApiClientOptions) {
      super({ baseUrl: graph.baseUrl, ...options });
    }
  }
  const readFile = async (path: unknown) => {
    const file = SAMPLE_FILES[String(path)];
    if (!file) throw new Error(`No sample file ${String(path)} for README examples`);
    return Buffer.from(file);
  };
  return {
    '@mynakit/cloud-api': { ...cloudApi, CloudApiClient },
    '@mynakit/cloud-api/testing': testing,
    'node:fs/promises': { readFile },
  };
}

async function runExample(
  example: Example,
  graph: FakeGraphApi,
  wa: cloudApi.CloudApiClient,
): Promise<string[]> {
  const modules = modulesFor(graph);
  const output: string[] = [];
  const log = (...values: unknown[]) => {
    output.push(values.map(String).join(' '));
  };
  const require = (specifier: string) => {
    if (!(specifier in modules)) throw new Error(`README examples cannot import ${specifier}`);
    return modules[specifier];
  };
  const names = ['require', 'exports', 'console', ...(createsClient(example.code) ? [] : ['wa'])];
  const run = new AsyncFunction(...names, transpile(example));
  await run(require, {}, { log, error: log, warn: log, info: log }, wa);
  return output;
}

/**
 * Type-check every example against the package source with the package's
 * compiler options. Each example becomes an in-memory module next to this file.
 */
function typeErrors(examples: ReadonlyArray<Example>): string[] {
  const config = ts.getParsedCommandLineOfConfigFile(
    `${PACKAGE_DIR}tsconfig.json`,
    { noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!config) throw new Error('Cannot read tsconfig.json');

  const sources = new Map<string, string>(
    examples.map((example) => {
      const prelude = createsClient(example.code)
        ? ''
        : "import type { CloudApiClient as SharedClient } from '../src/index.js';\ndeclare const wa: SharedClient;\n";
      const code = example.code
        .replaceAll("'@mynakit/cloud-api/testing'", "'../src/testing/index.js'")
        .replaceAll("'@mynakit/cloud-api'", "'../src/index.js'");
      return [`${PACKAGE_DIR}test/readme-${example.name}.mts`, prelude + code] as const;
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

/** What the shared fake must have seen, and the example printed, after an example that checks either. */
const AFTERWARDS: Readonly<Record<string, (graph: FakeGraphApi, output: string[]) => void>> = {
  'sixty-seconds': (graph) => {
    expect(graph.accepted).toHaveLength(1);
  },
  messages: (graph) => {
    expect(graph.accepted.map((m) => (m.payload as { type: string }).type)).toEqual([
      'template',
      'image',
      'interactive',
    ]);
    expect(graph.readReceipts).toHaveLength(1);
  },
  'business-scoped-user-id': (graph, output) => {
    expect(graph.accepted).toHaveLength(1);
    expect(graph.accepted[0]?.payload).toMatchObject({ recipient: 'US.7302945518260417' });
    expect(graph.accepted[0]?.payload).not.toHaveProperty('to');
    expect(output).toEqual(['US.7302945518260417']);
  },
  media: (graph) => {
    expect(graph.accepted).toHaveLength(1);
    expect(graph.media.size).toBe(0);
  },
  templates: (graph) => {
    expect(graph.requests.map((r) => r.method)).toEqual(['POST', 'GET', 'GET', 'POST', 'DELETE']);
    expect(graph.templates).toEqual([]);
  },
  'phone-number': (graph) => {
    expect(graph.businessProfile).toMatchObject({ about: 'Order help, 9am to 5pm' });
  },
};

const markdown = readFileSync(README, 'utf8');
const examples = readExamples(markdown);

describe('README examples', () => {
  let graph: FakeGraphApi;
  let wa: cloudApi.CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi();
    vi.stubEnv('WHATSAPP_TOKEN', graph.accessToken);
    vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', graph.phoneNumberId);
    vi.stubEnv('WHATSAPP_BUSINESS_ACCOUNT_ID', graph.businessAccountId);
    wa = new cloudApi.CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      businessAccountId: graph.businessAccountId,
      baseUrl: graph.baseUrl,
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await graph.close();
  });
  beforeEach(() => graph.reset());

  it('marks every TypeScript block, each under its own name', () => {
    expect(examples.length).toBeGreaterThan(0);
    expect(examples).toHaveLength((markdown.match(/^```ts$/gm) ?? []).length);
    expect(new Set(examples.map((e) => e.name)).size).toBe(examples.length);
  });

  it.each(examples.map((example) => [example.name, example] as const))(
    'runs the %s example against the fake',
    async (name, example) => {
      const output = await runExample(example, graph, wa);
      AFTERWARDS[name]?.(graph, output);
    },
  );

  it('type-checks every example against the package', { timeout: 60_000 }, () => {
    expect(typeErrors(examples)).toEqual([]);
  });
});
