import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { DEFAULT_GRAPH_API_VERSION, ValidationError } from '@mynakit/cloud-api';
import { startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createMynaMcpServer, type MynaMcpServer, TOOL_NAMES } from '../src/index.js';
import { InMemoryTransport, serveStdio } from '../src/sdk.js';
import { SERVER_NAME, serverInstructions, startServer } from '../src/server.js';
import { PACKAGE_VERSION } from '../src/version.js';
import { type Harness, startHarness } from './support/harness.js';
import { createLogSink } from './support/log-sink.js';
import {
  APP_SECRET_CANARY,
  expectNoSecrets,
  HTTP_TOKEN_CANARY,
  TOKEN_CANARY,
} from './support/secrets.js';

let harness: Harness | undefined;
let server: MynaMcpServer | undefined;
afterEach(async () => {
  await harness?.close();
  await server?.close();
  harness = undefined;
  server = undefined;
});

describe('createMynaMcpServer', () => {
  it('describes a dry-run server without secrets', async () => {
    server = await createMynaMcpServer({
      dryRun: true,
      accessToken: TOKEN_CANARY,
      appSecret: APP_SECRET_CANARY,
      httpToken: HTTP_TOKEN_CANARY,
      allowedRecipients: ['+1 555 000 1111', '15550002222'],
      log: () => {},
    });
    expect(server.info).toEqual({
      version: PACKAGE_VERSION,
      mode: 'dry_run',
      phoneNumberId: server.graph?.phoneNumberId,
      businessAccountId: server.graph?.businessAccountId,
      graphApiVersion: DEFAULT_GRAPH_API_VERSION,
      allowList: { enabled: true, size: 2 },
      toolsets: ['messages', 'media', 'templates', 'account', 'simulator'],
      tools: [...TOOL_NAMES],
    });
    expectNoSecrets(server.info);
  });

  it('counts phone numbers and business-scoped user ids together in the allow list size', async () => {
    server = await createMynaMcpServer({
      dryRun: true,
      allowedRecipients: ['+1 555 000 1111', 'US.abc123', 'GB.ENT.xyz789', '15550001111'],
      log: () => {},
    });
    expect(server.info.allowList).toEqual({ enabled: true, size: 3 });
  });

  it('acts on the configured number in live mode, with no fake', async () => {
    const graph = await startFakeGraphApi();
    try {
      server = await createMynaMcpServer({
        accessToken: graph.accessToken,
        phoneNumberId: graph.phoneNumberId,
        baseUrl: graph.baseUrl,
        graphApiVersion: 'v24.0',
        log: () => {},
      });
      expect(server.graph).toBeUndefined();
      expect(server.info).toMatchObject({
        mode: 'live',
        phoneNumberId: graph.phoneNumberId,
        graphApiVersion: 'v24.0',
        allowList: { enabled: false, size: 0 },
      });
      expect(server.info).not.toHaveProperty('businessAccountId');
    } finally {
      await graph.close();
    }
  });

  it('warns once at start in live mode without an allow list, and not otherwise', async () => {
    const graph = await startFakeGraphApi();
    const live = {
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
    };
    try {
      const open = createLogSink();
      server = await createMynaMcpServer({ ...live, log: open.write });
      expect(open.matching('warn:')).toEqual([expect.stringContaining('No allow list is set')]);
      await server.close();

      const listed = createLogSink();
      server = await createMynaMcpServer({
        ...live,
        allowedRecipients: ['15550001111'],
        log: listed.write,
      });
      expect(listed.matching('warn:')).toEqual([]);
      await server.close();

      const dry = createLogSink();
      server = await createMynaMcpServer({ dryRun: true, log: dry.write });
      expect(dry.matching('warn:')).toEqual([]);
    } finally {
      await graph.close();
    }
  });

  it('refuses invalid options and a root that does not exist', async () => {
    await expect(createMynaMcpServer({})).rejects.toBeInstanceOf(ValidationError);
    const error = await createMynaMcpServer({ dryRun: true, root: '/no/such/directory' }).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues.map((issue) => issue.path)).toEqual([['root']]);
  });

  it('resolves the root through symbolic links, against the working directory', async () => {
    const base = await mkdtemp(join(tmpdir(), 'myna-mcp-root-'));
    try {
      const started = await startServer(
        { dryRun: true, root: '.', log: () => {} },
        undefined,
        base,
      );
      server = started.server;
      expect(started.runtime.ctx.root).toBe(await realpath(base));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('hands out one SDK server that a client can connect to directly, in the 2025 era', async () => {
    server = await createMynaMcpServer({ dryRun: true, log: () => {} });
    expect(server.server).toBe(server.server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.server.connect(serverTransport);
    const client = new Client({ name: 'direct', version: '0.0.0' });
    await client.connect(clientTransport);
    expect(client.getProtocolEra()).toBe('legacy');
    expect((await client.listTools()).tools).toHaveLength(30);
    await client.close();
  });

  it('makes a new SDK server for each connection, which negotiates the 2026-07-28 revision', async () => {
    const myna = await createMynaMcpServer({
      dryRun: true,
      allowedRecipients: ['15550001111'],
      log: () => {},
    });
    server = myna;
    const first = myna.createServer();
    expect(myna.createServer()).not.toBe(first);
    expect(first).not.toBe(myna.server);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => myna.createServer(), { transport: serverTransport });
    const client = new Client(
      { name: 'factory', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(clientTransport);
    expect(client.getProtocolEra()).toBe('modern');
    expect((await client.listTools()).tools).toHaveLength(TOOL_NAMES.length);
    const sent = await client.callTool({
      name: 'send_text',
      arguments: { to: '15550001111', body: 'Hello, modern era' },
    });
    expect(sent.isError).not.toBe(true);
    // Every server the factory makes shares the one fake.
    expect(myna.graph?.accepted).toHaveLength(1);
    await client.close();
    await handle.close();
  });

  it('refuses to make an SDK server once closed', async () => {
    const myna = await createMynaMcpServer({ dryRun: true, log: () => {} });
    await myna.close();
    expect(() => myna.createServer()).toThrow(/closed/);
  });

  it('closes once, however often it is asked, and runs the close tasks', async () => {
    const started = await startServer({ dryRun: true, log: () => {} });
    const order: string[] = [];
    started.runtime.ctx.onClose(() => {
      order.push('first');
    });
    started.runtime.ctx.onClose(async () => {
      order.push('second');
    });
    await Promise.all([started.server.close(), started.server.close()]);
    await started.server.close();
    expect(order).toEqual(['second', 'first']);
    expect(started.runtime.ctx.closed).toBe(true);
  });
});

describe('what a client sees', () => {
  it.each(['modern', 'legacy'] as const)(
    'names the server myna with the package version, and gives instructions (%s era)',
    async (era) => {
      harness = await startHarness({ era });
      expect(harness.client.getServerVersion()).toMatchObject({
        name: SERVER_NAME,
        version: PACKAGE_VERSION,
      });
      const instructions = harness.client.getInstructions() ?? '';
      expect(instructions).toContain('doctor');
      expect(instructions).toContain('delivery_unknown');
      expect(instructions).toContain('[dry run]');
      expect(instructions).toContain('development number');
    },
  );
});

describe('serverInstructions', () => {
  it('says which mode the server is in, and whether an allow list applies', async () => {
    const dry = await startServer({
      dryRun: true,
      allowedRecipients: ['15550001111'],
      log: () => {},
    });
    const graph = await startFakeGraphApi();
    const live = await startServer({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      log: () => {},
    });
    try {
      const dryText = serverInstructions(dry.runtime.ctx);
      expect(dryText).toContain('dry-run mode');
      expect(dryText).toContain('allow list are accepted');
      expect(dryText).toContain('exactly one of the two');
      expect(dryText).toContain('`recipient` (a business-scoped user id)');
      expect(dryText).toContain('131062');
      const liveText = serverInstructions(live.runtime.ctx);
      expect(liveText).toContain('live mode');
      expect(liveText).toContain('no allow list is set');
      expect(liveText).toContain('exactly one of the two');
      expect(liveText).toContain('131062');
      expect(liveText).toContain('[dry run]');
      expect(liveText).toContain(graph.phoneNumberId);
    } finally {
      await dry.server.close();
      await live.server.close();
      await graph.close();
    }
  });
});
