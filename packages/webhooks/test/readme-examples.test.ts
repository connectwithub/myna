import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebhookPayload } from '@mynakit/cloud-api';
import * as cloudApi from '@mynakit/cloud-api';
import * as testing from '@mynakit/cloud-api/testing';
import { type FakeGraphApi, startFakeGraphApi } from '@mynakit/cloud-api/testing';
import ts from 'typescript';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as webhooks from '../src/index.js';
import * as simulatorModule from '../src/simulator/index.js';

// Every TypeScript example in the README runs here, exactly as written, against
// the fake Graph API, and type-checks against the package source.
//
// Conventions for README examples:
// - Mark each ```ts block with an `<!-- example: name -->` comment on the line
//   before it, or with `<!-- recipe: name -->` for a block that needs a package
//   this repository does not depend on (Express, Fastify). An unmarked ```ts
//   block fails this test. A recipe is type-checked against small stand-in
//   declarations of the framework calls it makes, and is never run; the README
//   may hold at most two.
// - An example runs as the body of an async function, so top-level `await` works.
//   It is transpiled to CommonJS, and its imports resolve as follows:
//   `@mynakit/cloud-api`, `@mynakit/cloud-api/testing`, `@mynakit/webhooks` and
//   `@mynakit/webhooks/simulator` to the sources of this repository, any other
//   `node:` module to the real one, with these exceptions:
//   - `node:http`: `createServer` records every server it makes, and the
//     harness closes each one when the example ends. An example that starts a
//     server needs no teardown code for the test; a server it closes itself
//     is fine too. The port comes from `process.env.PORT`, a free one.
//   - `node:fs/promises`: `writeFile` records what it is given and writes
//     nothing to disk.
// - `process.env.MYNA_APP_SECRET`, `MYNA_APP_SECRET_PREVIOUS`,
//   `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` and
//   `PORT` hold the values of a running fake and a free port, and every
//   `new CloudApiClient(…)` talks to that fake unless the block passes its own
//   `baseUrl`. The same goes for the secrets the simulator in an example signs
//   with: the example's `WebhookSimulator` is given the secret it names.
// - A block that uses `router` or `wa` without declaring it gets a router built
//   from those variables, and a client for the shared fake.
// - Relative fixture paths under `./fixtures/webhooks` resolve to a temporary
//   directory holding three recorded webhooks, for `replay` and
//   `loadRecordedWebhooks`.
// - `console` output is collected, not printed.
// - After the example has run, the harness delivers what the README promises
//   (see SCENARIOS): a signed message to the server or router the example made,
//   and the checks that example needs. Every example must have a scenario.

const README = fileURLToPath(new URL('../README.md', import.meta.url));
const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url));

const SECRET = 'readme-app-secret';
const PREVIOUS_SECRET = 'readme-previous-app-secret';
const VERIFY_TOKEN = 'readme-verify-token';
const USER = simulatorModule.SIMULATOR_DEFAULTS.user;

type Kind = 'example' | 'recipe';

interface Block {
  kind: Kind;
  name: string;
  code: string;
}

const BLOCK = /<!--\s*(example|recipe):\s*([\w-]+)\s*-->\r?\n```ts\r?\n([\s\S]*?)\r?\n```/g;

function readBlocks(markdown: string): Block[] {
  return [...markdown.matchAll(BLOCK)].map(([, kind = 'example', name = '', code = '']) => ({
    kind: kind as Kind,
    name,
    code,
  }));
}

/** A 1×1 PNG, for the media example to download. */
const PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQ748GAAIKARokMEdxAAAAAElFTkSuQmCC',
    'base64',
  ),
);

/** Whether the block declares `name` itself rather than using the shared one. */
const declares = (code: string, name: string) =>
  new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`).test(code);

function first<T>(items: ReadonlyArray<T>): T {
  const item = items[0];
  if (item === undefined) throw new Error('Expected the example to have made one');
  return item;
}

type FetchHandler = (request: Request) => Promise<Response>;

/** What an example left behind, for its scenario to inspect. */
interface Run {
  readonly graph: FakeGraphApi;
  readonly wa: cloudApi.CloudApiClient;
  /** A simulator that signs with the secret the examples read from the environment. */
  readonly sim: simulatorModule.WebhookSimulator;
  readonly servers: ReadonlyArray<http.Server>;
  readonly routers: ReadonlyArray<webhooks.WebhookRouter>;
  /** What the example exported: route handlers, a worker. */
  readonly exports: Readonly<Record<string, unknown>>;
  /** Files the example wrote through `node:fs/promises`, by path. */
  readonly writes: ReadonlyMap<string, Uint8Array>;
  /** The example's console output, one entry per call. */
  readonly output: ReadonlyArray<string>;
  /** Every claim the example's routers made on a store the example gave them. */
  readonly claims: ReadonlyArray<Claim>;
}

interface Claim {
  readonly key: string;
  readonly ttlSeconds: number;
  /** What the store answered: whether this was the first claim of the key. */
  readonly first: boolean;
}

interface Shared {
  readonly graph: FakeGraphApi;
  readonly wa: cloudApi.CloudApiClient;
  readonly sim: simulatorModule.WebhookSimulator;
  readonly fixtureDir: string;
}

const FIXTURE_PREFIX = './fixtures/webhooks';

type AsyncFunctionConstructor = new (
  ...parameters: string[]
) => (...args: unknown[]) => Promise<unknown>;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as AsyncFunctionConstructor;
const nodeRequire = createRequire(import.meta.url);

function transpile(block: Block): string {
  const output = ts.transpileModule(block.code, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      esModuleInterop: true,
    },
    fileName: `${block.name}.ts`,
    reportDiagnostics: true,
  });
  const problems = (output.diagnostics ?? []).map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  );
  if (problems.length > 0) throw new Error(`${block.name}: ${problems.join('; ')}`);
  return output.outputText;
}

async function closeServer(server: http.Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function freePort(): Promise<number> {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await closeServer(server);
  return port;
}

/** Run one example, and hand its leftovers to `inspect` before cleaning up. */
async function withExample(
  block: Block,
  shared: Shared,
  inspect: (run: Run) => Promise<void>,
): Promise<void> {
  const servers: http.Server[] = [];
  const routers: webhooks.WebhookRouter[] = [];
  const writes = new Map<string, Uint8Array>();
  const claims: Claim[] = [];
  const exported: Record<string, unknown> = {};
  const output: string[] = [];

  class CloudApiClient extends cloudApi.CloudApiClient {
    constructor(options: cloudApi.CloudApiClientOptions) {
      super({ baseUrl: shared.graph.baseUrl, ...options });
    }
  }
  class WebhookRouter extends webhooks.WebhookRouter {
    constructor(options: webhooks.WebhookRouterOptions) {
      const { dedupe } = options;
      super({
        ...options,
        dedupe: dedupe && typeof dedupe === 'object' ? recording(dedupe) : dedupe,
      });
      routers.push(this);
    }
  }
  /** The same store, noting every claim made on it. */
  const recording = (store: webhooks.DedupeStore): webhooks.DedupeStore => ({
    claim: async (key, ttlSeconds) => {
      const first = await store.claim(key, ttlSeconds);
      claims.push({ key, ttlSeconds, first });
      return first;
    },
    release: (key) => store.release(key),
  });
  class WebhookSimulator extends simulatorModule.WebhookSimulator {
    override replay(
      target: simulatorModule.DeliveryTarget,
      source: string | ReadonlyArray<simulatorModule.RecordedWebhook>,
      options?: simulatorModule.ReplayOptions,
    ) {
      return super.replay(
        target,
        typeof source === 'string' ? samplePath(source) : source,
        options,
      );
    }
  }
  const samplePath = (path: string) =>
    path.startsWith(FIXTURE_PREFIX)
      ? join(shared.fixtureDir, path.slice(FIXTURE_PREFIX.length))
      : path;
  const createServer = (...args: unknown[]) => {
    const server = (http.createServer as (...a: unknown[]) => http.Server)(...args);
    servers.push(server);
    return server;
  };
  const modules: Record<string, unknown> = {
    '@mynakit/cloud-api': { ...cloudApi, CloudApiClient },
    '@mynakit/cloud-api/testing': testing,
    '@mynakit/webhooks': { ...webhooks, WebhookRouter },
    '@mynakit/webhooks/simulator': {
      ...simulatorModule,
      WebhookSimulator,
      loadRecordedWebhooks: (path: string) =>
        simulatorModule.loadRecordedWebhooks(samplePath(path)),
    },
    'node:http': { ...http, createServer },
    'node:fs/promises': {
      ...fsPromises,
      writeFile: async (path: unknown, data: unknown) => {
        writes.set(String(path), Uint8Array.from(data as Uint8Array));
      },
    },
  };
  const require = (specifier: string) => {
    if (specifier in modules) return modules[specifier];
    if (specifier.startsWith('node:')) return nodeRequire(specifier);
    throw new Error(`README examples cannot import ${specifier}`);
  };
  const log = (...values: unknown[]) => {
    output.push(values.map(String).join(' '));
  };

  const parameters: Array<[string, unknown]> = [
    ['require', require],
    ['exports', exported],
    ['console', { log, error: log, warn: log, info: log }],
  ];
  if (!declares(block.code, 'router')) {
    parameters.push([
      'router',
      new WebhookRouter({ appSecret: SECRET, verifyToken: VERIFY_TOKEN }),
    ]);
  }
  if (!declares(block.code, 'wa')) parameters.push(['wa', shared.wa]);

  // What the router's default `onError` writes to the real console.
  const reported: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => {
    reported.push(values.map(String).join(' '));
  });
  try {
    const run = new AsyncFunction(...parameters.map(([name]) => name), transpile(block));
    await run(...parameters.map(([, value]) => value));
    await inspect({
      graph: shared.graph,
      wa: shared.wa,
      sim: shared.sim,
      servers,
      routers,
      exports: exported,
      writes,
      output,
      claims,
    });
    // Refused signatures are expected where an example is shown a forged request;
    // anything else the default `onError` reports is a handler, store or adapter problem.
    expect(reported.filter((line) => !line.includes(': signature: '))).toEqual([]);
  } finally {
    spy.mockRestore();
    await Promise.all(servers.map(closeServer));
  }
}

const urlOf = (server: http.Server, path = '/') =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;

const lines = (run: Run, prefix: string) => run.output.filter((line) => line.startsWith(prefix));

const handshakeQuery = (token: string, challenge: string) =>
  `?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=${challenge}`;

async function expectHandshake(url: string): Promise<void> {
  const answer = await fetch(`${url}${handshakeQuery(VERIFY_TOKEN, '1158201444')}`);
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe('1158201444');
  expect((await fetch(`${url}${handshakeQuery('wrong-token', '1')}`)).status).toBe(403);
}

/** Header values of a webhook request as fetch `Headers`. */
function headersOf(source: webhooks.WebhookRequest['headers']): Headers {
  if (source instanceof Headers) return source;
  const headers = new Headers();
  for (const [name, value] of Object.entries(source)) {
    for (const item of typeof value === 'string' ? [value] : (value ?? [])) {
      headers.append(name, item);
    }
  }
  return headers;
}

/** A fetch `Request` carrying the signed bytes of a simulated webhook. */
function toRequest(webhook: webhooks.WebhookRequest, url: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: headersOf(webhook.headers),
    body: webhook.rawBody ?? null,
  });
}

const handlerOf = (run: Run, name: string) => run.exports[name] as FetchHandler;

/**
 * What each example must do once it has run. The harness delivers a signed
 * message to the server or router the example made, and checks what that
 * example promises.
 */
const SCENARIOS: Readonly<Record<string, (run: Run) => Promise<void>>> = {
  'sixty-seconds': async (run) => {
    const server = first(run.servers);
    await expectHandshake(urlOf(server));

    const result = await run.sim.deliver(
      urlOf(server),
      run.sim.build('message.text', { body: 'Hello' }),
    );

    expect(result.status).toBe(200);
    expect(run.graph.accepted).toHaveLength(1);
    expect(first(run.graph.accepted).payload).toMatchObject({
      to: USER,
      type: 'text',
      text: { body: 'You said: Hello' },
    });
  },

  events: async (run) => {
    const router = first(run.routers);
    const { sim } = run;
    const deliveries = [
      sim.build('message.image', { mediaId: 'media-1', caption: 'Hi' }),
      sim.build('message.location', { latitude: 48.8584, longitude: 2.2945 }),
      sim.build('message.reaction', { emoji: null }),
      sim.build('status.failed', { code: 131026 }),
      sim.build('message.text'),
    ];
    for (const payload of deliveries) expect((await sim.deliver(router, payload)).status).toBe(200);

    expect(run.output).toContain('image media-1 Hi');
    expect(run.output).toContain('location 48.8584 2.2945');
    expect(run.output).toContain('reaction removed');
    expect(run.output).toContain('failed 131026 recipient false');
    expect(lines(run, 'message.text message:wamid.')).toHaveLength(1);
  },

  media: async (run) => {
    const { id } = await run.wa.media.upload({
      file: Buffer.from(PNG),
      mimeType: 'image/png',
      filename: 'receipt.png',
    });

    const result = await run.sim.deliver(
      first(run.routers),
      run.sim.build('message.image', { mediaId: id }),
    );

    expect(result.status).toBe(200);
    expect(run.writes.size).toBe(1);
    const [path, bytes] = first([...run.writes]);
    expect(path).toMatch(/^\.\/inbox\/wamid\./);
    expect(Buffer.from(bytes)).toEqual(Buffer.from(PNG));
    expect(run.output).toContain(`saved image/png ${PNG.byteLength}`);
  },

  identity: async (run) => {
    const router = first(run.routers);
    const deliver = async (payload: WebhookPayload) =>
      expect((await run.sim.deliver(router, payload)).status).toBe(200);

    // A sender with a phone number is stored under their business-scoped user id,
    // and answered at the number.
    await deliver(run.sim.build('message.text', { body: 'Hi' }));
    const [, key, phone] = first(run.output).split(' ');
    expect(key).toMatch(/^US\.\d{20}$/);
    expect(phone).toBe(USER);
    expect(first(run.graph.accepted).payload).toMatchObject({ to: USER });

    // A sender whose number Meta leaves out is answered at their user id.
    await deliver(
      run.sim.build('message.text', { from: null, fromUserId: 'US.4821093716550274', body: 'Hi' }),
    );
    expect(run.output).toContain('customer US.4821093716550274 no phone number');
    const answered = run.graph.accepted.at(-1)?.payload;
    expect(answered).toMatchObject({ recipient: 'US.4821093716550274' });
    expect(answered).not.toHaveProperty('to');

    // A number change moves the record from the old id to the new one.
    await deliver(run.sim.build('message.system'));
    const moved = lines(run, 'moved ').map((line) => line.split(' '));
    expect(moved).toHaveLength(1);
    const [, before, , after] = first(moved);
    expect(before).toBe(key);
    expect(after).toMatch(/^US\.\d{20}$/);
    expect(after).not.toBe(key);
  },

  deduplication: async (run) => {
    const router = first(run.routers);
    const payload = run.sim.build('message.text', { body: 'Hello' });

    const result = await run.sim.deliver(router, payload);
    expect(result.status).toBe(200);
    expect((await run.sim.deliver(router, payload)).status).toBe(200);

    expect(lines(run, 'handling ')).toHaveLength(1);
    // The router asked the example's store, once per delivery, for seven days.
    expect(run.claims.map((claim) => claim.first)).toEqual([true, false]);
    expect(new Set(run.claims.map((claim) => claim.key)).size).toBe(1);
    expect(first(run.claims).key).toMatch(/^message:wamid\./);
    expect(run.claims.every((claim) => claim.ttlSeconds === 7 * 24 * 60 * 60)).toBe(true);
  },

  dispatch: async (run) => {
    const started = Date.now();

    const result = await run.sim.deliver(first(run.routers), run.sim.build('message.text'));

    expect(result.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2_000); // the handler would sleep for five seconds
    await vi.waitFor(() => expect(lines(run, 'timeout message.text')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lines(run, 'finished')).toHaveLength(0);
    // The sleep rejects when the signal aborts; the call was already reported as a timeout.
    expect(lines(run, 'handler')).toHaveLength(0);
  },

  queue: async (run) => {
    const GET = handlerOf(run, 'GET');
    const POST = handlerOf(run, 'POST');
    const work = run.exports.work as () => Promise<void>;
    const url = 'http://localhost/webhook';
    const payload = run.sim.build('message.text', { body: 'queued' });
    const signed = run.sim.request(payload);

    const handshake = await GET(new Request(`${url}${handshakeQuery(VERIFY_TOKEN, '77')}`));
    expect(handshake.status).toBe(200);
    expect(await handshake.text()).toBe('77');

    expect((await POST(toRequest(signed, url))).status).toBe(200);
    expect(lines(run, 'worker handles')).toHaveLength(0); // nothing ran in the web process
    await work();
    expect(lines(run, 'worker handles')).toHaveLength(1);

    expect((await POST(toRequest(signed, url))).status).toBe(200); // queued twice ...
    await work();
    expect(lines(run, 'worker handles')).toHaveLength(1); // ... handled once

    const forged = run.sim.request(run.sim.build('message.text'), { appSecret: 'not-the-secret' });
    expect((await POST(toRequest(forged, url))).status).toBe(401);
    await work();
    expect(lines(run, 'worker handles')).toHaveLength(1);
  },

  'node-listener': async (run) => {
    const server = first(run.servers);
    await expectHandshake(urlOf(server, '/webhook'));

    const delivered = await run.sim.deliver(
      urlOf(server, '/webhook'),
      run.sim.build('message.text', { body: 'Hello' }),
    );
    const elsewhere = await run.sim.deliver(urlOf(server, '/other'), run.sim.build('message.text'));

    expect(delivered.status).toBe(200);
    expect(run.output).toContain(`${USER} Hello`);
    expect(elsewhere.status).toBe(404);
  },

  'fetch-handler': async (run) => {
    const GET = handlerOf(run, 'GET');
    const POST = handlerOf(run, 'POST');
    const url = 'http://localhost/api/whatsapp';
    const signed = run.sim.request(run.sim.build('message.text', { body: 'Hello' }));

    expect(run.exports.runtime).toBe('nodejs');
    expect(GET).toBe(POST);
    const handshake = await GET(new Request(`${url}${handshakeQuery(VERIFY_TOKEN, '4242')}`));
    expect(handshake.status).toBe(200);
    expect(await handshake.text()).toBe('4242');
    expect((await POST(toRequest(signed, url))).status).toBe(200);
    expect(run.output).toContain(`${USER} Hello`);

    const forged = run.sim.request(run.sim.build('message.text'), { signature: null });
    expect((await POST(toRequest(forged, url))).status).toBe(401);
  },

  'status-tracking': async (run) => {
    const router = first(run.routers);
    const messageId = first(run.graph.accepted).id; // the send the example made

    // Out of order: read first, then the statuses that must not move it back.
    const results = await run.sim.loop(run.graph, router, { order: 'reverse' }).flush();
    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    expect(lines(run, 'order-4521 ')).toEqual(['order-4521 read in progress']);

    const failed = run.sim.build('status.failed', {
      messageId,
      callbackData: 'order-4521',
      code: 131026,
    });
    expect((await run.sim.deliver(router, failed)).status).toBe(200);
    expect(lines(run, 'order-4521 ')).toEqual([
      'order-4521 read in progress',
      'order-4521 failed final',
    ]);
  },

  rotation: async (run) => {
    const router = first(run.routers);
    const { sim } = run;

    const current = await sim.deliver(router, sim.build('message.text'));
    const previous = await sim.deliver(router, sim.build('message.text'), {
      appSecret: PREVIOUS_SECRET,
    });
    const third = await sim.deliver(router, sim.build('message.text'), {
      appSecret: 'a-third-secret',
    });

    expect([current.status, previous.status, third.status]).toEqual([200, 200, 401]);
    expect(lines(run, 'accepted ')).toHaveLength(2);
  },

  'simulator-deliver': async (run) => {
    expect(run.output).toEqual([
      `${USER} says Hello`,
      '200',
      'failed: recipient',
      '401',
      `${USER} says Over HTTP`,
      '200',
    ]);
    expect(run.servers.every((server) => !server.listening)).toBe(true); // the example closed it
  },

  'simulator-loop': async (run) => {
    expect(run.output).toEqual(['failed: recipient', 'read failed']);
  },

  'simulator-replay': async (run) => {
    expect(run.output).toEqual([
      'message.text',
      'status.sent',
      'status.read',
      '200,200,200',
      'message.text',
      'status.sent',
      'status.read',
      'status.read',
    ]);
  },
};

/** Recorded webhooks for the replay example, 100 ms and 300 ms apart. */
async function writeSampleFixtures(dir: string): Promise<void> {
  const sim = new simulatorModule.WebhookSimulator({ appSecret: SECRET });
  const start = Date.parse('2026-10-01T10:00:00.000Z');
  const samples: ReadonlyArray<
    readonly [string, webhooks.WebhookEventName, WebhookPayload, number]
  > = [
    ['01-greeting.json', 'message.text', sim.build('message.text', { body: 'Hello' }), 0],
    ['02-sent.json', 'status.sent', sim.build('status.sent'), 100],
    ['03-read.json', 'status.read', sim.build('status.read'), 400],
  ];
  for (const [file, event, body, offset] of samples) {
    const recorded = {
      meta: {
        recordedOn: '2026-10-01',
        receivedAt: new Date(start + offset).toISOString(),
        events: [event],
      },
      body,
    };
    await fsPromises.writeFile(join(dir, file), JSON.stringify(recorded, null, 2));
  }
}

/**
 * What the recipes' frameworks look like to the compiler: only the calls the
 * recipes make, written against Node's own types. They are not the frameworks'
 * declarations, so a recipe that type-checks here still needs a look when a
 * framework changes.
 */
const FRAMEWORK_SHIMS = `
declare module 'express' {
  import type { IncomingMessage, ServerResponse } from 'node:http';
  type Handler = (
    req: IncomingMessage & { body?: unknown },
    res: ServerResponse,
    next: (error?: unknown) => void,
  ) => void;
  interface Application {
    get(path: string, ...handlers: Handler[]): Application;
    post(path: string, ...handlers: Handler[]): Application;
    listen(port: number): unknown;
  }
  interface Express {
    (): Application;
    raw(options?: { type?: string; limit?: number | string }): Handler;
  }
  const express: Express;
  export default express;
}

declare module 'fastify' {
  import type { IncomingMessage, ServerResponse } from 'node:http';
  interface FastifyRequest {
    raw: IncomingMessage;
    body: unknown;
  }
  interface FastifyReply {
    raw: ServerResponse;
    hijack(): FastifyReply;
  }
  interface FastifyInstance {
    addContentTypeParser(
      contentType: string,
      options: { parseAs: 'buffer' | 'string' },
      parser: (
        request: FastifyRequest,
        body: Buffer,
        done: (error: Error | null, body?: unknown) => void,
      ) => void,
    ): void;
    route(options: {
      method: string | string[];
      url: string;
      handler: (request: FastifyRequest, reply: FastifyReply) => void;
    }): void;
    register(plugin: (scope: FastifyInstance) => Promise<void>): Promise<void>;
    listen(options: { port: number }): Promise<string>;
  }
  function Fastify(options?: { bodyLimit?: number }): FastifyInstance;
  export default Fastify;
}
`;

/**
 * Type-check every block against the package source with the package's compiler
 * options. Each block becomes an in-memory module next to this file.
 */
function typeErrors(blocks: ReadonlyArray<Block>): string[] {
  const config = ts.getParsedCommandLineOfConfigFile(
    `${PACKAGE_DIR}tsconfig.json`,
    { noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!config) throw new Error('Cannot read tsconfig.json');

  const shims = `${PACKAGE_DIR}test/readme-framework-shims.d.ts`;
  const sources = new Map<string, string>(
    blocks.map((block) => {
      const prelude = [
        declares(block.code, 'router')
          ? ''
          : "import type { WebhookRouter as SharedRouter } from '../src/index.js';\ndeclare const router: SharedRouter;",
        declares(block.code, 'wa')
          ? ''
          : "import type { CloudApiClient as SharedClient } from '@mynakit/cloud-api';\ndeclare const wa: SharedClient;",
      ]
        .filter((line) => line !== '')
        .map((line) => `${line}\n`)
        .join('');
      const code = block.code
        .replaceAll("'@mynakit/webhooks/simulator'", "'../src/simulator/index.js'")
        .replaceAll("'@mynakit/webhooks'", "'../src/index.js'");
      return [`${PACKAGE_DIR}test/readme-${block.name}.mts`, prelude + code] as const;
    }),
  );
  const checked = [...sources.keys()];
  sources.set(shims, FRAMEWORK_SHIMS);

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
    ...checked.flatMap((file) => {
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

const markdown = readFileSync(README, 'utf8');
const blocks = readBlocks(markdown);
const examples = blocks.filter((block) => block.kind === 'example');
const recipes = blocks.filter((block) => block.kind === 'recipe');

describe('README examples', () => {
  it('marks every TypeScript block, each under its own name', () => {
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks).toHaveLength((markdown.match(/^```ts$/gm) ?? []).length);
    expect(new Set(blocks.map((block) => block.name)).size).toBe(blocks.length);
  });

  it('keeps recipes to the two frameworks that need one', () => {
    expect(recipes.map((recipe) => recipe.name).sort()).toEqual(['express', 'fastify']);
  });

  it('has a scenario for every example, and no scenario without one', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(examples.map((example) => example.name).sort());
  });

  it('type-checks every example and recipe against the package', { timeout: 60_000 }, () => {
    expect(typeErrors(blocks)).toEqual([]);
  });

  describe('run against the fake', () => {
    let graph: FakeGraphApi | undefined;
    let fixtureDir: string | undefined;
    let shared: Shared;

    beforeAll(async () => {
      graph = await startFakeGraphApi();
      fixtureDir = await fsPromises.mkdtemp(join(tmpdir(), 'myna-webhooks-readme-'));
      await writeSampleFixtures(fixtureDir);
      vi.stubEnv('MYNA_APP_SECRET', SECRET);
      vi.stubEnv('MYNA_APP_SECRET_PREVIOUS', PREVIOUS_SECRET);
      vi.stubEnv('WHATSAPP_VERIFY_TOKEN', VERIFY_TOKEN);
      vi.stubEnv('WHATSAPP_TOKEN', graph.accessToken);
      vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', graph.phoneNumberId);
      vi.stubEnv('PORT', String(await freePort()));
      shared = {
        graph,
        fixtureDir,
        sim: new simulatorModule.WebhookSimulator({ appSecret: SECRET }),
        wa: new cloudApi.CloudApiClient({
          accessToken: graph.accessToken,
          phoneNumberId: graph.phoneNumberId,
          baseUrl: graph.baseUrl,
        }),
      };
    });
    afterAll(async () => {
      vi.unstubAllEnvs();
      await graph?.close();
      if (fixtureDir) await fsPromises.rm(fixtureDir, { recursive: true, force: true });
    });
    beforeEach(() => graph?.reset());

    it.each(examples.map((example) => [example.name, example] as const))(
      'runs the %s example',
      async (name, example) => {
        const scenario = SCENARIOS[name];
        if (!scenario) throw new Error(`No scenario for the ${name} example`);
        await withExample(example, shared, scenario);
      },
    );
  });
});
