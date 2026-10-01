import { request } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ValidationError } from '@mynakit/cloud-api';
import { type FakeGraphApi, startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { afterEach, describe, expect, it } from 'vitest';
import type { MynaMcpServerOptions } from '../src/config.js';
import { MYNA_MCP_DEFAULTS } from '../src/defaults.js';
import { TOOL_NAMES } from '../src/names.js';
import { type HttpServerHandle, type StartedServer, startServer } from '../src/server.js';
import { serveHttp } from '../src/transports/http.js';
import { createLogSink, type LogSink } from './support/log-sink.js';
import {
  APP_SECRET_CANARY,
  expectNoSecrets,
  HTTP_TOKEN_CANARY,
  TOKEN_CANARY,
} from './support/secrets.js';

const RECIPIENT = '15550001111';

/** A 2025-era `initialize` request: a POST any healthy endpoint answers with 200. */
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw-http-test', version: '0.0.0' },
  },
});

/** A tool call that would send a message if it reached the tool. */
const SEND = JSON.stringify({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name: 'send_text', arguments: { to: RECIPIENT, body: 'should never be sent' } },
});

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/**
 * One request over a fresh connection, with full control of the headers (`fetch`
 * ignores a `Host` header). A body given as chunks is sent chunked, without a length.
 */
function raw(
  url: string,
  init: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Buffer | ReadonlyArray<Buffer>;
  } = {},
): Promise<RawResponse> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port,
        path: init.path ?? target.pathname,
        method: init.method ?? 'POST',
        headers: init.headers ?? MCP_HEADERS,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    const body = init.body;
    if (Array.isArray(body)) {
      for (const chunk of body) req.write(chunk);
      req.end();
    } else {
      req.end(body as string | Buffer | undefined);
    }
  });
}

/** An SDK client over Streamable HTTP. */
async function connect(
  url: string,
  options: { era?: 'modern' | 'legacy'; token?: string } = {},
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    ...(options.token === undefined
      ? {}
      : { requestInit: { headers: { authorization: `Bearer ${options.token}` } } }),
  });
  const client = new Client(
    { name: 'http-test-client', version: '0.0.0' },
    options.era === 'legacy' ? {} : { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  return client;
}

describe('serveHttp', () => {
  let started: StartedServer | undefined;
  let liveGraph: FakeGraphApi | undefined;
  let logs: LogSink;
  const clients: Client[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => {});
    await started?.server.close();
    started = undefined;
    await liveGraph?.close();
    liveGraph = undefined;
  });

  async function dryRun(options: MynaMcpServerOptions = {}): Promise<StartedServer> {
    logs = createLogSink();
    started = await startServer({
      dryRun: true,
      accessToken: TOKEN_CANARY,
      appSecret: APP_SECRET_CANARY,
      allowedRecipients: [RECIPIENT],
      log: logs.write,
      ...options,
    });
    return started;
  }

  async function live(options: MynaMcpServerOptions = {}): Promise<StartedServer> {
    logs = createLogSink();
    liveGraph = await startFakeGraphApi({ accessToken: TOKEN_CANARY });
    started = await startServer({
      accessToken: liveGraph.accessToken,
      phoneNumberId: liveGraph.phoneNumberId,
      baseUrl: liveGraph.baseUrl,
      appSecret: APP_SECRET_CANARY,
      allowedRecipients: [RECIPIENT],
      log: logs.write,
      ...options,
    });
    return started;
  }

  async function client(url: string, options?: { era?: 'modern' | 'legacy'; token?: string }) {
    const connected = await connect(url, options);
    clients.push(connected);
    return connected;
  }

  it.each(['modern', 'legacy'] as const)(
    'listens on 127.0.0.1 in a dry run and serves a %s-era SDK client',
    async (era) => {
      const { runtime, server } = await dryRun();
      const http = await serveHttp(runtime, { port: 0 });
      expect(http.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

      const sdk = await client(http.url, { era });
      expect(sdk.getProtocolEra()).toBe(era);
      const tools = await sdk.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);

      const doctor = await sdk.callTool({ name: 'doctor', arguments: {} });
      expect(doctor.isError).not.toBe(true);
      expect(doctor.structuredContent).toMatchObject({ mode: 'dry_run', ok: true });

      const sent = await sdk.callTool({
        name: 'send_text',
        arguments: { to: RECIPIENT, body: 'Hello over HTTP' },
      });
      expect(sent.isError).not.toBe(true);
      const messageId = (sent.structuredContent as { messageId?: string }).messageId;
      expect(messageId).toMatch(/^wamid\./);
      expect(server.graph?.accepted.at(-1)?.id).toBe(messageId);
    },
  );

  it.each(['modern', 'legacy'] as const)(
    'answers every %s-era request with JSON, never a stream',
    async (era) => {
      const { runtime, server } = await dryRun();
      const http = await serveHttp(runtime, { port: 0 });
      const answers: Array<{ method: string; status: number; type: string }> = [];
      const recording = async (url: string | URL, init?: RequestInit) => {
        const response = await fetch(url, init);
        answers.push({
          method: init?.method ?? 'GET',
          status: response.status,
          type: response.headers.get('content-type') ?? '',
        });
        return response;
      };
      const sdk = new Client(
        { name: 'http-json-test', version: '0.0.0' },
        era === 'legacy' ? {} : { versionNegotiation: { mode: 'auto' } },
      );
      clients.push(sdk);
      await sdk.connect(new StreamableHTTPClientTransport(new URL(http.url), { fetch: recording }));
      expect(sdk.getProtocolEra()).toBe(era);
      expect((await sdk.listTools()).tools).toHaveLength(TOOL_NAMES.length);
      const sent = await sdk.callTool({
        name: 'send_text',
        arguments: { to: RECIPIENT, body: `Hello in the ${era} era` },
      });
      expect(sent.isError).not.toBe(true);
      expect(server.graph?.accepted).toHaveLength(1);

      const results = answers.filter((answer) => answer.method === 'POST' && answer.status === 200);
      expect(results.length).toBeGreaterThanOrEqual(3);
      for (const answer of results) expect(answer.type).toMatch(/^application\/json/);
      expect(answers.filter((answer) => answer.type.startsWith('text/event-stream'))).toEqual([]);
    },
  );

  it('answers a 2025-era handshake and call with JSON over plain fetch', async () => {
    const { runtime } = await dryRun();
    const http = await serveHttp(runtime, { port: 0 });
    const post = (body: string, headers: Record<string, string> = {}) =>
      fetch(http.url, { method: 'POST', headers: { ...MCP_HEADERS, ...headers }, body });

    const initialize = await post(INITIALIZE);
    expect(initialize.status).toBe(200);
    expect(initialize.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await initialize.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-06-18', serverInfo: { name: 'myna' } },
    });

    const list = await post(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }), {
      'mcp-protocol-version': '2025-06-18',
    });
    expect(list.status).toBe(200);
    expect(list.headers.get('content-type')).toMatch(/^application\/json/);
    const listed = (await list.json()) as {
      id: number;
      result: { tools: Array<{ name: string }> };
    };
    expect(listed.id).toBe(3);
    expect(listed.result.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
  });

  it('refuses other paths, other methods, foreign hosts and foreign origins before any tool runs', async () => {
    const { runtime, server } = await dryRun();
    const http = await serveHttp(runtime, { port: 0 });
    const { port } = new URL(http.url);
    const graph = server.graph as FakeGraphApi;
    const before = graph.requests.length;

    const otherPath = await raw(http.url, { path: '/other', body: SEND });
    expect(otherPath.status).toBe(404);

    const get = await raw(http.url, { method: 'GET', headers: { accept: 'text/event-stream' } });
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe('POST');

    const evilHost = await raw(http.url, {
      headers: { ...MCP_HEADERS, host: 'evil.example' },
      body: SEND,
    });
    expect(evilHost.status).toBe(403);
    const wrongPort = await raw(http.url, {
      headers: { ...MCP_HEADERS, host: `127.0.0.1:${Number(port) + 1}` },
      body: SEND,
    });
    expect(wrongPort.status).toBe(403);

    const evilOrigin = await raw(http.url, {
      headers: { ...MCP_HEADERS, origin: 'http://evil.example' },
      body: SEND,
    });
    expect(evilOrigin.status).toBe(403);
    const loopbackOtherPort = await raw(http.url, {
      headers: { ...MCP_HEADERS, origin: `http://localhost:${Number(port) + 1}` },
      body: SEND,
    });
    expect(loopbackOtherPort.status).toBe(403);
    const nullOrigin = await raw(http.url, {
      headers: { ...MCP_HEADERS, origin: 'null' },
      body: SEND,
    });
    expect(nullOrigin.status).toBe(403);

    for (const response of [otherPath, get, evilHost, wrongPort, evilOrigin]) {
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(JSON.parse(response.body)).toMatchObject({ jsonrpc: '2.0', error: { code: -32_000 } });
    }
    expect(graph.requests.length).toBe(before);
    expect(graph.accepted).toHaveLength(0);
  });

  it('accepts a loopback origin with the port, and localhost as the host', async () => {
    const { runtime } = await dryRun();
    const http = await serveHttp(runtime, { port: 0 });
    const { port } = new URL(http.url);

    const origin = await raw(http.url, {
      headers: { ...MCP_HEADERS, origin: `http://localhost:${port}` },
      body: INITIALIZE,
    });
    expect(origin.status).toBe(200);
    expect(origin.headers['access-control-allow-origin']).toBeUndefined();

    const localhost = await raw(http.url, {
      headers: { ...MCP_HEADERS, host: `localhost:${port}` },
      body: INITIALIZE,
    });
    expect(localhost.status).toBe(200);
  });

  it('answers 413 to a body over the cap, with or without a length, before any tool runs', async () => {
    const { runtime, server } = await dryRun();
    const http = await serveHttp(runtime, { port: 0 });
    const graph = server.graph as FakeGraphApi;
    const before = graph.requests.length;
    const cap = MYNA_MCP_DEFAULTS.httpMaxBodyBytes;

    const withLength = await raw(http.url, { body: Buffer.alloc(cap + 1, 0x20) });
    expect(withLength.status).toBe(413);

    const half = Buffer.alloc(Math.ceil((cap + 1) / 2), 0x20);
    const chunked = await raw(http.url, { body: [half, half] });
    expect(chunked.status).toBe(413);

    expect(graph.requests.length).toBe(before);
  });

  it('shares one fake and one send window between clients that connect in turn', async () => {
    const { runtime, server } = await dryRun({ maxSendsPerMinute: 2 });
    const http = await serveHttp(runtime, { port: 0 });
    const send = (sdk: Client) =>
      sdk.callTool({ name: 'send_text', arguments: { to: RECIPIENT, body: 'Hi' } });

    const first = await connect(http.url);
    expect((await send(first)).isError).not.toBe(true);
    await first.close();

    const second = await client(http.url, { era: 'legacy' });
    expect((await send(second)).isError).not.toBe(true);
    expect(server.graph?.accepted).toHaveLength(2);

    const third = await send(second);
    expect(third.isError).toBe(true);
    expect(JSON.stringify(third.content)).toContain('local_rate_limit');
    expect(server.graph?.accepted).toHaveLength(2);
  });

  it('requires the bearer token in a dry run when one is configured', async () => {
    const { runtime } = await dryRun({ httpToken: HTTP_TOKEN_CANARY });
    const http = await serveHttp(runtime, { port: 0 });

    const missing = await raw(http.url, { body: INITIALIZE });
    expect(missing.status).toBe(401);
    expect(missing.headers['www-authenticate']).toBe('Bearer');
    const right = await raw(http.url, {
      headers: { ...MCP_HEADERS, authorization: `Bearer ${HTTP_TOKEN_CANARY}` },
      body: INITIALIZE,
    });
    expect(right.status).toBe(200);
  });

  it('refuses to serve HTTP in live mode without a token, naming MYNA_MCP_HTTP_TOKEN', async () => {
    const { runtime } = await live();
    const error = await serveHttp(runtime, { port: 0 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).message).toContain('MYNA_MCP_HTTP_TOKEN');
    expect((error as ValidationError).issues.map((issue) => issue.path)).toEqual([['httpToken']]);
  });

  it('answers 401 to a missing or wrong bearer token in live mode, and serves the right one', async () => {
    const { runtime } = await live({ httpToken: HTTP_TOKEN_CANARY });
    const http = await serveHttp(runtime, { port: 0 });
    const graph = liveGraph as FakeGraphApi;
    const before = graph.requests.length;

    const answers = [
      await raw(http.url, { body: SEND }),
      await raw(http.url, {
        headers: { ...MCP_HEADERS, authorization: `Bearer ${HTTP_TOKEN_CANARY}x` },
        body: SEND,
      }),
      await raw(http.url, {
        headers: { ...MCP_HEADERS, authorization: `Basic ${HTTP_TOKEN_CANARY}` },
        body: SEND,
      }),
      await raw(http.url, {
        headers: { ...MCP_HEADERS, authorization: 'Bearer short' },
        body: SEND,
      }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([401, 401, 401, 401]);
    expect(graph.requests.length).toBe(before);

    const sdk = await client(http.url, { token: HTTP_TOKEN_CANARY });
    const doctor = await sdk.callTool({ name: 'doctor', arguments: {} });
    expect(doctor.structuredContent).toMatchObject({ mode: 'live' });
    const sent = await sdk.callTool({
      name: 'send_text',
      arguments: { to: RECIPIENT, body: 'Hello, live' },
    });
    expect(sent.isError).not.toBe(true);
    expect(graph.accepted).toHaveLength(1);

    expectNoSecrets(answers);
    expectNoSecrets(logs.lines);
  });

  it('never puts a secret in a refusal or in the log', async () => {
    const { runtime } = await dryRun({ httpToken: HTTP_TOKEN_CANARY });
    const http = await serveHttp(runtime, { port: 0 });
    const answers = [
      await raw(http.url, { body: SEND }),
      await raw(http.url, { headers: { ...MCP_HEADERS, host: 'evil.example' }, body: SEND }),
      await raw(http.url, {
        headers: { ...MCP_HEADERS, authorization: `Bearer ${HTTP_TOKEN_CANARY}` },
        body: Buffer.alloc(MYNA_MCP_DEFAULTS.httpMaxBodyBytes + 1, 0x20),
      }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([401, 403, 413]);
    expectNoSecrets(answers);
    expectNoSecrets(logs.lines);
  });

  it.each([
    [{ host: '0.0.0.0' }, 'host'],
    [{ host: '192.168.1.10' }, 'host'],
    [{ port: 70_000 }, 'port'],
    [{ port: 1.5 }, 'port'],
    [{ path: 'mcp' }, 'path'],
  ])('refuses %o with a ValidationError', async (options, key) => {
    const { runtime } = await dryRun();
    const error = await serveHttp(runtime, options as never).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues.map((issue) => issue.path)).toEqual([[key]]);
  });

  it('refuses to serve once the server is closed', async () => {
    const { runtime, server } = await dryRun();
    await server.close();
    await expect(serveHttp(runtime, { port: 0 })).rejects.toThrow(/closed/);
  });

  it('rejects when the port is in use', async () => {
    const { runtime } = await dryRun();
    const first = await serveHttp(runtime, { port: 0 });
    const port = Number(new URL(first.url).port);
    await expect(serveHttp(runtime, { port })).rejects.toThrow(/in use/);
  });

  it('closes promptly with a keep-alive connection open, and refuses connections after', async () => {
    const { runtime } = await dryRun();
    const http: HttpServerHandle = await serveHttp(runtime, { port: 0 });
    const response = await fetch(http.url, {
      method: 'POST',
      headers: MCP_HEADERS,
      body: INITIALIZE,
    });
    expect(response.status).toBe(200);
    await response.text();

    const startedAt = Date.now();
    await http.close();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    await expect(fetch(http.url, { method: 'POST', body: INITIALIZE })).rejects.toThrow();
    await http.close();
  });

  it('closes with the server, through MynaMcpServer.serveHttp', async () => {
    const { server } = await dryRun();
    const http = await server.serveHttp({ port: 0 });
    const sdk = await connect(http.url);
    expect((await sdk.listTools()).tools).toHaveLength(TOOL_NAMES.length);
    await sdk.close();

    await server.close();
    started = undefined;
    await expect(fetch(http.url, { method: 'POST', body: INITIALIZE })).rejects.toThrow();
  });
});
