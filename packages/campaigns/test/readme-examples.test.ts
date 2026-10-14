import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as cloudApi from '@mynakit/cloud-api';
import * as testing from '@mynakit/cloud-api/testing';
import { type FakeGraphApi, startFakeGraphApi } from '@mynakit/cloud-api/testing';
import * as ioredis from 'ioredis';
import ts from 'typescript';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeCallbackData,
  numberBucketKey,
  RECIPIENT_KEY_PATTERN,
  sendJobId,
} from '../src/ids.js';
import * as campaigns from '../src/index.js';
import { describeWithRedis, openRedisScope, type RedisScope, redisUrl } from './support/redis.js';

// Every TypeScript example in the README runs here, exactly as written, against
// the fake Graph API, and type-checks against the package source.
//
// Conventions for README examples:
// - Mark each ```ts block with an `<!-- example: name -->` comment on the line
//   before it. An unmarked ```ts block fails this test, and every example needs
//   a scenario below.
// - A block runs as the body of an async function, so top-level `await` works.
//   It is transpiled to CommonJS, and its imports resolve as follows:
//   `@mynakit/campaigns`, `@mynakit/cloud-api` and `@mynakit/cloud-api/testing`
//   to the sources of this repository, `ioredis` as described below, and any
//   `node:` module to the real one.
// - `process.env.WHATSAPP_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID` hold the token
//   and phone-number id of a running fake Graph API, and every `CampaignRunner`
//   and `CloudApiClient` an example makes talks to that fake, unless the block
//   passes its own `baseUrl`. `process.env.REDIS_URL` holds a placeholder, or the
//   Redis under test. `process.on` records its handlers and `process.exit`
//   records its code instead of ending the test run.
// - A block may use these names without declaring them, and gets:
//   - `options`: runner options on a fresh memory store, queue and token bucket,
//     the fake as the client, an audience of twelve recipients and, per
//     scenario, a throughput
//   - `runner`: a `CampaignRunner` on those options with its worker started
//   - `bucket`: the token bucket in those options
//   - `redis`: a stand-in connection that counts `quit()` calls
//   - `router`: a stand-in for the `WebhookRouter` of `@mynakit/webhooks`, whose
//     `on('status', …)` records the handler so the scenario can deliver
//     statuses to it. Its event has the fields of that package's status event.
// - The sixty-seconds example is written for Redis. Without `MYNA_REDIS_URL`
//   its Redis classes are replaced by the memory classes and `ioredis` by an
//   inert connection, so the block runs as written but never touches Redis; it
//   is still type-checked against the real classes. With `MYNA_REDIS_URL` the
//   same block runs again on that Redis, under a random key prefix and queue
//   name that are deleted afterwards. No other example needs Redis.
// - `console` output is collected, not printed.
// - After a block has run, its scenario checks what the README promises.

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

const markdown = readFileSync(README, 'utf8');
const examples = readExamples(markdown);

// ---------------------------------------------------------------------------
// Names an example may use without declaring them
// ---------------------------------------------------------------------------

const SHARED_NAMES = ['options', 'runner', 'bucket', 'redis', 'router'] as const;
type SharedName = (typeof SHARED_NAMES)[number];

/** Whether the block declares `name` itself rather than using the shared one. */
const declares = (code: string, name: string) =>
  new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`).test(code);

/** Whether the block mentions `name` as a variable of its own scope. */
const mentions = (code: string, name: string) =>
  new RegExp(`(?:^|[^\\w$.]|\\.\\.\\.)${name}\\b`).test(code);

/** The shared names the block relies on. */
function sharedNamesOf(code: string): SharedName[] {
  return SHARED_NAMES.filter((name) => mentions(code, name) && !declares(code, name));
}

// ---------------------------------------------------------------------------
// The audience and the stand-ins
// ---------------------------------------------------------------------------

/** Recipient `i`: `to` is `1555000` and `i` padded to four digits, and the key is `c{i}`. */
function contact(i: number): { to: string; key: string } {
  return { to: `1555000${String(i).padStart(4, '0')}`, key: `c${i}` };
}
const CONTACTS = Array.from({ length: 12 }, (_, i) => contact(i));

/** A `failNext` predicate that matches the send to one recipient, by `to` or `recipient`. */
function sentTo(target: string): (request: testing.RecordedRequest) => boolean {
  return (request) => {
    const body = request.body as { to?: unknown; recipient?: unknown } | undefined;
    return body?.to === target || body?.recipient === target;
  };
}

interface SentPayload {
  to?: string;
  recipient?: string;
  biz_opaque_callback_data?: string;
}
const payloadOf = (message: testing.AcceptedMessage) => message.payload as SentPayload;

/** A connection that does nothing, for a block that opens one when no Redis is under test. */
class InertRedis {
  quitCalls = 0;
  async quit(): Promise<string> {
    this.quitCalls += 1;
    return 'OK';
  }
  disconnect(): void {}
}

interface ClassifiedErrorLike {
  code: number;
  title: string | undefined;
  message: string | undefined;
  details: string | undefined;
  category: cloudApi.ErrorCategory;
  retryable: boolean;
  raw: cloudApi.WebhookError;
}

/** The fields of a status event of `@mynakit/webhooks` that the README's glue reads. */
interface StatusEventLike {
  name: string;
  messageId: string;
  status: string;
  callbackData: string | undefined;
  pricing: cloudApi.Pricing | undefined;
  errors: ReadonlyArray<ClassifiedErrorLike>;
  update: { timestamp: string };
}

type StatusHandler = (event: StatusEventLike) => unknown;

class StandInRouter {
  readonly handlers: Array<{ selector: string; handler: StatusHandler }> = [];
  on(selector: string, handler: StatusHandler): () => void {
    this.handlers.push({ selector, handler });
    return () => {};
  }
}

function statusEvent(
  status: string,
  message: testing.AcceptedMessage,
  errors: ClassifiedErrorLike[] = [],
): StatusEventLike {
  return {
    name: `status.${status}`,
    messageId: message.id,
    status,
    callbackData: payloadOf(message).biz_opaque_callback_data,
    pricing:
      status === 'delivered'
        ? { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' }
        : undefined,
    errors,
    update: { timestamp: '1759300000' },
  };
}

// ---------------------------------------------------------------------------
// Running one example
// ---------------------------------------------------------------------------

/** What a scenario asks for before the block runs. */
interface Scenario {
  /** Messages per second in the shared `options`. Default 1000. */
  readonly throughput?: number;
  /**
   * Run the `spring-sale` campaign to the end on the shared runner first. With
   * `dropAt`, the connection of that recipient's send is dropped.
   */
  readonly before?: { readonly dropAt?: number };
  /** What the block must have left behind. */
  readonly check: (run: Run) => Promise<void> | void;
}

/** What a block left behind, for its scenario. */
interface Run {
  readonly graph: FakeGraphApi;
  /** Fakes the block started itself. */
  readonly graphs: ReadonlyArray<FakeGraphApi>;
  /** The block's console output, one entry per call. */
  readonly output: ReadonlyArray<string>;
  /** Every runner made while the block ran, the shared one first when there was one. */
  readonly runners: ReadonlyArray<campaigns.CampaignRunner>;
  /** The shared runner, when the block used it. */
  readonly shared: campaigns.CampaignRunner | undefined;
  readonly router: StandInRouter;
  readonly redis: InertRedis;
  /** Handlers the block registered with `process.on`, by signal. */
  readonly signals: ReadonlyMap<string, () => unknown>;
  /** Codes the block passed to `process.exit`. */
  readonly exits: ReadonlyArray<number>;
}

type AsyncFunctionConstructor = new (
  ...parameters: string[]
) => (...args: unknown[]) => Promise<unknown>;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as AsyncFunctionConstructor;
const nodeRequire = createRequire(import.meta.url);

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

/** Poll until the campaign's run is no longer `running`. */
async function settled(runner: campaigns.CampaignRunner, campaignId: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while ((await runner.get(campaignId))?.run.status === 'running') {
    if (Date.now() > deadline) throw new Error(`Campaign ${campaignId} is still running`);
    await sleep(20);
  }
}

/** How a run of the sixty-seconds example gets its Redis classes. */
type Mode = { readonly kind: 'memory' } | { readonly kind: 'redis'; readonly scope: RedisScope };

const formatValue = (value: unknown): string =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));

async function runExample(example: Example, graph: FakeGraphApi, mode: Mode): Promise<void> {
  const scenario = SCENARIOS[example.name];
  if (!scenario) throw new Error(`No scenario for the ${example.name} example`);

  const output: string[] = [];
  const runners: campaigns.CampaignRunner[] = [];
  const graphs: FakeGraphApi[] = [];
  const signals = new Map<string, () => unknown>();
  const exits: number[] = [];
  const router = new StandInRouter();
  const redis = new InertRedis();

  const store = new campaigns.MemoryCampaignStore();
  const queue = new campaigns.MemoryCampaignQueue();
  const bucket = new campaigns.MemoryTokenBucket();
  const options: campaigns.CampaignRunnerOptions = {
    store,
    queue,
    bucket,
    client: {
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
    },
    audience: () => campaigns.audienceFromArray(CONTACTS),
    rateLimit: { throughput: scenario.throughput ?? 1000 },
    concurrency: 4,
  };

  // Every runner an example makes talks to the fake, and is closed afterwards.
  const withBaseUrl = (
    client: campaigns.CampaignRunnerOptions['client'],
  ): campaigns.CampaignRunnerOptions['client'] =>
    typeof client === 'function'
      ? async (ref) => ({ baseUrl: graph.baseUrl, ...(await client(ref)) })
      : { baseUrl: graph.baseUrl, ...client };
  class CampaignRunner extends campaigns.CampaignRunner {
    constructor(runnerOptions: campaigns.CampaignRunnerOptions) {
      super({ ...runnerOptions, client: withBaseUrl(runnerOptions.client) });
      runners.push(this);
    }
  }
  class CloudApiClient extends cloudApi.CloudApiClient {
    constructor(clientOptions: cloudApi.CloudApiClientOptions) {
      super({ baseUrl: graph.baseUrl, ...clientOptions });
    }
  }
  const startOwnGraph = async (graphOptions?: testing.FakeGraphApiOptions) => {
    const own = await startFakeGraphApi(graphOptions);
    graphs.push(own);
    return own;
  };

  // Redis classes: the memory ones when no Redis is under test, or the real ones
  // under the test's own prefix and queue name.
  const redisClasses: Record<string, unknown> & { Redis: unknown } =
    mode.kind === 'redis'
      ? (() => {
          const { scope } = mode;
          class RedisCampaignStore extends campaigns.RedisCampaignStore {
            constructor(storeOptions: campaigns.RedisCampaignStoreOptions) {
              super({ ...storeOptions, prefix: scope.prefix });
            }
          }
          class BullMqCampaignQueue extends campaigns.BullMqCampaignQueue {
            constructor(queueOptions: campaigns.BullMqCampaignQueueOptions) {
              super({ ...queueOptions, queueName: scope.queueName });
            }
          }
          class RedisTokenBucket extends campaigns.RedisTokenBucket {
            constructor(bucketOptions: campaigns.RedisTokenBucketOptions) {
              super({ ...bucketOptions, prefix: scope.prefix });
            }
          }
          class Redis extends ioredis.Redis {
            constructor(_url: string, redisOptions: ioredis.RedisOptions = {}) {
              super(scope.url, redisOptions);
            }
          }
          return { RedisCampaignStore, BullMqCampaignQueue, RedisTokenBucket, Redis };
        })()
      : {
          RedisCampaignStore: class extends campaigns.MemoryCampaignStore {
            // The options are for Redis; the memory class takes none of them.
            constructor(_options?: unknown) {
              super();
            }
          },
          BullMqCampaignQueue: class extends campaigns.MemoryCampaignQueue {},
          RedisTokenBucket: class extends campaigns.MemoryTokenBucket {
            // The options are for Redis; the memory class takes none of them.
            constructor(_options?: unknown) {
              super();
            }
          },
          Redis: InertRedis,
        };
  const { Redis, ...classes } = redisClasses;

  const modules: Record<string, unknown> = {
    '@mynakit/campaigns': { ...campaigns, ...classes, CampaignRunner },
    '@mynakit/cloud-api': { ...cloudApi, CloudApiClient },
    '@mynakit/cloud-api/testing': { ...testing, startFakeGraphApi: startOwnGraph },
    ioredis: { ...ioredis, Redis },
  };
  const require = (moduleName: string) => {
    if (moduleName in modules) return modules[moduleName];
    if (moduleName.startsWith('node:')) return nodeRequire(moduleName);
    throw new Error(`README examples cannot import ${moduleName}`);
  };
  const log = (...values: unknown[]) => {
    output.push(values.map(formatValue).join(' '));
  };
  const fakeProcess: NodeJS.Process = new Proxy(process, {
    get(target, property) {
      if (property === 'on') {
        return (signal: string, handler: () => unknown) => {
          signals.set(signal, handler);
          return fakeProcess;
        };
      }
      if (property === 'exit') {
        return (code?: number) => {
          exits.push(code ?? 0);
        };
      }
      return Reflect.get(target, property, target);
    },
  });

  const used = sharedNamesOf(example.code);
  let shared: campaigns.CampaignRunner | undefined;
  if (used.includes('runner')) {
    shared = new CampaignRunner(options);
    await shared.run();
    if (scenario.before) {
      const { dropAt } = scenario.before;
      if (dropAt !== undefined) {
        graph.failNext({ kind: 'drop-connection' }, { when: sentTo(contact(dropAt).to) });
      }
      await shared.create({
        id: 'spring-sale',
        phoneNumberId: graph.phoneNumberId,
        template: { name: 'spring_sale', language: 'en_US', body: ['10%'] },
        audience: { list: 'spring-sale' },
      });
      await settled(shared, 'spring-sale');
    }
  }

  const values: Record<SharedName, unknown> = {
    options,
    runner: shared,
    bucket,
    redis,
    router,
  };
  const parameters: Array<[string, unknown]> = [
    ['require', require],
    ['exports', {}],
    ['console', { log, error: log, warn: log, info: log }],
    ['process', fakeProcess],
    ...used.map((name): [string, unknown] => [name, values[name]]),
  ];

  try {
    const run = new AsyncFunction(...parameters.map(([name]) => name), transpile(example));
    await run(...parameters.map(([, value]) => value));
    await scenario.check({
      graph,
      graphs,
      output,
      runners,
      shared,
      router,
      redis,
      signals,
      exits,
    });
  } finally {
    await Promise.allSettled(runners.map((r) => r.close({ timeoutMs: 2000 })));
    await Promise.allSettled([queue.close({ timeoutMs: 2000 })]);
    await Promise.allSettled(graphs.map((g) => g.close()));
  }
}

// ---------------------------------------------------------------------------
// Scenarios: what each example must have done
// ---------------------------------------------------------------------------

function onlyRunner(run: Run): campaigns.CampaignRunner {
  const [runner] = run.runners;
  if (!runner) throw new Error('Expected the example to have made a runner');
  return runner;
}

const SCENARIOS: Readonly<Record<string, Scenario>> = {
  'sixty-seconds': {
    check({ graph, output }) {
      expect(graph.accepted).toHaveLength(3);
      // Sorted: BullMQ workers send concurrently, so the order of three sends is not fixed.
      expect(graph.accepted.map((m) => payloadOf(m).to).sort()).toEqual([
        '15550001001',
        '15550001002',
        '15550001003',
      ]);
      // Each send carries callback data that names its campaign, attempt and recipient.
      expect(graph.accepted.map((m) => payloadOf(m).biz_opaque_callback_data).sort()).toEqual([
        'mc1|spring-sale|1|ana',
        'mc1|spring-sale|1|ben',
        'mc1|spring-sale|1|chloe',
      ]);
      // onProgress reported, and the script printed the counters of the finished run.
      expect(output.some((line) => line.startsWith('running '))).toBe(true);
      const counters = output
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as campaigns.CampaignCounters);
      expect(counters).toContainEqual(expect.objectContaining({ queued: 3, sent: 3 }));
    },
  },

  'status-webhook': {
    before: {},
    async check(run) {
      const { shared } = run;
      if (!shared) throw new Error('Expected the shared runner');
      expect(run.router.handlers.map((h) => h.selector)).toEqual(['status']);
      const entry = run.router.handlers[0];
      if (!entry) throw new Error('Expected a status handler');
      const { handler } = entry;

      const [first, second] = run.graph.accepted;
      if (!first || !second) throw new Error('Expected two accepted messages');
      await handler(statusEvent('delivered', first));
      await handler(
        statusEvent('failed', second, [
          {
            code: 131049,
            title: 'Message not delivered to maintain healthy ecosystem engagement',
            message: undefined,
            details: undefined,
            category: 'recipient',
            retryable: false,
            raw: {
              code: 131049,
              title: 'Message not delivered to maintain healthy ecosystem engagement',
            },
          },
        ]),
      );

      const campaign = await shared.get('spring-sale');
      expect(campaign?.run.status).toBe('completed');
      expect(campaign?.counters).toMatchObject({
        queued: CONTACTS.length,
        sent: CONTACTS.length - 1,
        delivered: 1,
        failed: 1,
      });
    },
  },

  'unknown-recipients': {
    before: { dropAt: 3 },
    check({ graph, output }) {
      // The dropped connection left c3 unknown, and the listing found it.
      expect(output).toEqual(['c3 delivery_unknown']);
      expect(graph.accepted).toHaveLength(CONTACTS.length - 1);
    },
  },

  outcomes: {
    check({ output, runners }) {
      expect(output).toEqual(['halt-run', 'retry', 'fail-recipient']);
      expect(runners).toHaveLength(1);
    },
  },

  tenants: {
    async check(run) {
      const runner = onlyRunner(run);
      await settled(runner, 'acme-welcome');
      const campaign = await runner.get('acme-welcome');
      expect(campaign?.tenantId).toBe('acme');
      expect(campaign?.run.status).toBe('completed');
      expect(run.graph.accepted).toHaveLength(CONTACTS.length);
    },
  },

  'shared-bucket': {
    check({ graph }) {
      const [message, ...others] = graph.accepted;
      if (!message) throw new Error('Expected the example to send a message');
      expect(others).toEqual([]);
      expect(payloadOf(message).to).toBe('15550001001');
    },
  },

  'run-lifecycle': {
    // Slow enough that the run is still going when the example pauses and cancels it.
    throughput: 10,
    async check({ graph, output, shared }) {
      expect(output[0]).toBe('scheduled');
      expect(output.at(-1)).toBe('cannot resume: the campaign is cancelled');
      expect(graph.accepted.length).toBeLessThan(CONTACTS.length);
      // purge removed the campaign.
      expect(await shared?.get('summer-sale')).toBeUndefined();
    },
  },

  hooks: {
    async check({ graph, output }) {
      // A hook runs just after the write that caused it, so it may land a moment after the run ends.
      await vi.waitFor(() => {
        expect(output).toContain('welcome-back: running -> completed');
        expect(output.some((line) => line.startsWith('welcome-back completed '))).toBe(true);
      });
      expect(graph.accepted).toHaveLength(CONTACTS.length);
    },
  },

  statuses: {
    check({ output }) {
      expect(output).toEqual(['delivered', 'read', 'delivered', 'sent', 'sent']);
    },
  },

  shutdown: {
    async check(run) {
      const handler = run.signals.get('SIGTERM');
      if (!handler) throw new Error('Expected a SIGTERM handler');
      expect(run.exits).toEqual([]);
      await handler();
      expect(run.redis.quitCalls).toBe(1);
      expect(run.exits).toEqual([0]);
    },
  },

  audiences: {
    check({ output }) {
      // A phone number when the contact has one, else the business-scoped user id.
      expect(output).toEqual([
        'ana +15550001001 ["Ana"]',
        'ben +15550001002 ["Ben"]',
        'chloe US.5d7e9a04 ["Chloe"]',
      ]);
    },
  },

  'memory-testing': {
    check({ graphs, output }) {
      const [own] = graphs;
      if (!own) throw new Error('Expected the example to start its own fake');
      expect(own.accepted).toHaveLength(99);
      expect(output).toHaveLength(2);
      expect(JSON.parse(output[0] ?? '')).toMatchObject({ queued: 100, sent: 99, failed: 1 });
      expect(output[1]).toBe('99');
    },
  },
};

// ---------------------------------------------------------------------------
// Type-checking
// ---------------------------------------------------------------------------

/** What a block that relies on a shared name sees: a declaration of its type. */
const SHARED_DECLARATIONS: Readonly<Record<SharedName, string>> = {
  options:
    "import type { CampaignRunnerOptions as SharedOptions } from '../src/index.js';\ndeclare const options: SharedOptions;",
  runner:
    "import type { CampaignRunner as SharedRunner } from '../src/index.js';\ndeclare const runner: SharedRunner;",
  bucket:
    "import type { TokenBucket as SharedBucket } from '../src/index.js';\ndeclare const bucket: SharedBucket;",
  redis: "import type { Redis as SharedRedis } from 'ioredis';\ndeclare const redis: SharedRedis;",
  // The status event of @mynakit/webhooks, as far as the glue reads it.
  router: [
    "import type { ErrorCategory, Pricing, WebhookError } from '@mynakit/cloud-api';",
    'interface ClassifiedWebhookError {',
    '  readonly code: number;',
    '  readonly title: string | undefined;',
    '  readonly message: string | undefined;',
    '  readonly details: string | undefined;',
    '  readonly category: ErrorCategory;',
    '  readonly retryable: boolean;',
    '  readonly raw: WebhookError;',
    '}',
    'interface StatusEvent {',
    '  readonly name: string;',
    '  readonly messageId: string;',
    '  readonly status: string;',
    '  readonly callbackData: string | undefined;',
    '  readonly pricing: Pricing | undefined;',
    '  readonly errors: ReadonlyArray<ClassifiedWebhookError>;',
    '  readonly update: { readonly timestamp: string };',
    '}',
    'declare const router: { on(selector: "status", handler: (event: StatusEvent) => unknown): () => void };',
  ].join('\n'),
};

/**
 * Type-check every example against the package source with the package's
 * compiler options. Each example becomes an in-memory module next to this file.
 */
function typeErrors(blocks: ReadonlyArray<Example>): string[] {
  const config = ts.getParsedCommandLineOfConfigFile(
    `${PACKAGE_DIR}tsconfig.json`,
    { noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!config) throw new Error('Cannot read tsconfig.json');

  const sources = new Map<string, string>(
    blocks.map((block) => {
      const prelude = sharedNamesOf(block.code)
        .map((name) => `${SHARED_DECLARATIONS[name]}\n`)
        .join('');
      const code = block.code.replaceAll("'@mynakit/campaigns'", "'../src/index.js'");
      return [
        `${PACKAGE_DIR}test/readme-${block.name}.mts`,
        `${prelude}${code}\nexport {};\n`,
      ] as const;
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
// The tests
// ---------------------------------------------------------------------------

/** The lines of one README section, from its heading to the next of the same level. */
function section(title: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const start = lines.indexOf(`## ${title}`);
  if (start === -1) throw new Error(`README has no "${title}" section`);
  const end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

/** The cells of a table row. */
const cells = (line: string) =>
  line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());

describe('README', () => {
  it('marks every TypeScript block, each under its own name', () => {
    expect(examples.length).toBeGreaterThan(0);
    expect(examples).toHaveLength((markdown.match(/^```ts$/gm) ?? []).length);
    expect(new Set(examples.map((e) => e.name)).size).toBe(examples.length);
  });

  it('has a scenario for every example, and no scenario without one', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(examples.map((e) => e.name).sort());
  });

  it('has the sections a reader looks for', () => {
    const headings = markdown
      .split(/\r?\n/)
      .filter((line) => line.startsWith('## '))
      .map((line) => line.slice(3));
    expect(headings).toEqual(
      expect.arrayContaining([
        'Sixty seconds',
        'How a run works',
        'Outcomes',
        'Rate limits',
        'Pause, resume, cancel, purge',
        'Hooks',
        'Statuses',
        'In production',
        'Options',
        'Testing without Redis',
        'Not yet',
      ]),
    );
  });

  it('lists every code action, with the action the package uses', () => {
    const rows = section('Outcomes')
      .filter((line) => line.startsWith('| '))
      .map(cells);
    for (const [code, action] of Object.entries(campaigns.DEFAULT_CODE_ACTIONS)) {
      const row = rows.find(([codes]) => codes?.split(/,\s*/).includes(code));
      expect(row, `a row for code ${code}`).toBeDefined();
      expect(row?.[1], `the action for code ${code}`).toBe(`\`${action}\``);
    }
  });

  it('lists every runner default, with its value', () => {
    const rows = section('Options').filter((line) => line.startsWith('| '));
    for (const [name, value] of Object.entries(campaigns.DEFAULT_RUNNER_OPTIONS)) {
      const row = rows.find((line) => line.startsWith(`| \`${name}\``));
      expect(row, `a row for ${name}`).toBeDefined();
      expect(cells(row ?? '')[1], `the default of ${name}`).toBe(`\`${value}\``);
    }
  });

  it('names every runner method and every hook', () => {
    const methods = [
      'create',
      'start',
      'pause',
      'resume',
      'cancel',
      'get',
      'recipients',
      'applyStatus',
      'purge',
      'run',
      'close',
    ];
    for (const method of methods) {
      expect(markdown, `the method ${method}`).toMatch(new RegExp(`\`${method}\`|\\b${method}\\(`));
    }
    const hookRows = section('Hooks').filter((line) => line.startsWith('| '));
    for (const hook of [
      'onProgress',
      'onRecipientOutcome',
      'onRunStateChange',
      'reserve',
      'settle',
      'onError',
    ]) {
      expect(
        hookRows.some((line) => line.startsWith(`| \`${hook}\``)),
        `the hook ${hook}`,
      ).toBe(true);
    }
  });

  it('describes the ids and callback data the package writes', () => {
    // The formats in the text are the ones the package builds, with placeholders.
    expect(markdown).toContain('mc1|{campaignId}|{runAttempt}|{recipientKey}');
    expect(markdown).toContain('s|{campaignId}|{runAttempt}|{recipientKey}');
    expect(markdown).toContain('e|{campaignId}|{runAttempt}|{pass}');
    expect(encodeCallbackData({ campaignId: 'sale', runAttempt: 1, recipientKey: 'ana' })).toBe(
      'mc1|sale|1|ana',
    );
    expect(sendJobId({ campaignId: 'sale', runAttempt: 1, recipientKey: 'ana' })).toBe(
      's|sale|1|ana',
    );
    expect(markdown).toContain('`number:{phoneNumberId}`');
    expect(numberBucketKey('1000')).toBe('number:1000');
    expect(markdown).toContain('[A-Za-z0-9_-]{1,64}');
    expect(markdown).toContain('[A-Za-z0-9._@+=-]{1,135}');
    expect(RECIPIENT_KEY_PATTERN.source).toBe('^[A-Za-z0-9._@+=-]{1,135}$');
  });

  it('type-checks every example against the package', { timeout: 120_000 }, () => {
    expect(typeErrors(examples)).toEqual([]);
  });
});

describe('README examples', () => {
  let graph: FakeGraphApi;

  beforeAll(async () => {
    graph = await startFakeGraphApi();
    vi.stubEnv('WHATSAPP_TOKEN', graph.accessToken);
    vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', graph.phoneNumberId);
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:6379');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await graph.close();
  });
  beforeEach(() => graph.reset());

  it.each(examples.map((example) => [example.name, example] as const))(
    'runs the %s example against the fake',
    { timeout: 60_000 },
    async (_name, example) => {
      await runExample(example, graph, { kind: 'memory' });
    },
  );
});

describeWithRedis('README examples on Redis', () => {
  it('runs the sixty-seconds example on a real Redis', { timeout: 60_000 }, async () => {
    const url = redisUrl;
    if (url === undefined) throw new Error('MYNA_REDIS_URL is not set');
    const example = examples.find((e) => e.name === 'sixty-seconds');
    if (!example) throw new Error('The README has no sixty-seconds example');

    const fake = await startFakeGraphApi();
    const scope = await openRedisScope(url);
    vi.stubEnv('WHATSAPP_TOKEN', fake.accessToken);
    vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', fake.phoneNumberId);
    vi.stubEnv('REDIS_URL', url);
    try {
      await runExample(example, fake, { kind: 'redis', scope });
      // Everything the example wrote is under the test's own prefix and queue name.
      const keys = await scope.ownKeys();
      expect(keys.some((key) => key.startsWith(`${scope.prefix}:spring-sale:`))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await scope.cleanup();
      await fake.close();
    }
  });
});
