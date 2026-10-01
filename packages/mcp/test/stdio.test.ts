import { PassThrough } from 'node:stream';
import { Client, type Transport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/names.js';
import { StdioServerTransport } from '../src/sdk.js';
import { type StartedServer, startServer } from '../src/server.js';
import { redirectConsole, serveStdio } from '../src/transports/stdio.js';
import { createLogSink } from './support/log-sink.js';
import { APP_SECRET_CANARY, expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

/** Two pipes between a server and a client, with everything the server wrote to its stdout. */
function pipes() {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const written: Buffer[] = [];
  toClient.on('data', (chunk: Buffer) => written.push(chunk));
  return {
    toServer,
    toClient,
    /** The server's stdout so far, one entry per line. */
    lines: () => Buffer.concat(written).toString('utf8').split('\n').filter(Boolean),
    /** A client transport over the same pipes: newline-delimited JSON-RPC both ways. */
    clientTransport: () => new StdioServerTransport(toClient, toServer) as unknown as Transport,
  };
}

function clientFor(era: 'modern' | 'legacy'): Client {
  return new Client(
    { name: 'stdio-test-client', version: '0.0.0' },
    era === 'modern' ? { versionNegotiation: { mode: 'auto' } } : {},
  );
}

describe('serveStdio', () => {
  let started: StartedServer | undefined;
  afterEach(async () => {
    await started?.server.close();
    started = undefined;
  });

  it.each(['modern', 'legacy'] as const)(
    'serves a %s-era client until the input ends, writing only MCP messages to stdout',
    async (era) => {
      const logs = createLogSink();
      started = await startServer({
        dryRun: true,
        accessToken: TOKEN_CANARY,
        appSecret: APP_SECRET_CANARY,
        log: logs.write,
      });
      const io = pipes();
      let ended = false;
      const served = serveStdio(started.runtime, { stdin: io.toServer, stdout: io.toClient }).then(
        () => {
          ended = true;
        },
      );

      const client = clientFor(era);
      await client.connect(io.clientTransport());
      expect(client.getProtocolEra()).toBe(era);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
      const doctor = await client.callTool({ name: 'doctor', arguments: {} });
      expect(doctor.isError).not.toBe(true);
      expect(doctor.structuredContent).toMatchObject({ mode: 'dry_run', ok: true });
      expect(ended).toBe(false);

      io.toServer.end();
      await served;
      expect(ended).toBe(true);
      await client.close();

      const lines = io.lines();
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
      }
      expectNoSecrets(lines);
      expectNoSecrets(logs.lines);
    },
  );

  it('ends when the server closes, with the input still open', async () => {
    started = await startServer({ dryRun: true, log: () => {} });
    const io = pipes();
    const served = serveStdio(started.runtime, { stdin: io.toServer, stdout: io.toClient });
    const client = clientFor('legacy');
    await client.connect(io.clientTransport());
    await client.listTools();

    await started.server.close();
    await expect(served).resolves.toBeUndefined();
    await client.close();
  });

  it('ends at once when the input has already ended', async () => {
    started = await startServer({ dryRun: true, log: () => {} });
    const io = pipes();
    io.toServer.end();
    io.toServer.resume();
    await expect(
      serveStdio(started.runtime, { stdin: io.toServer, stdout: io.toClient }),
    ).resolves.toBeUndefined();
    expect(io.lines()).toEqual([]);
  });

  it('refuses to serve once the server is closed', async () => {
    started = await startServer({ dryRun: true, log: () => {} });
    await started.server.close();
    const io = pipes();
    await expect(
      serveStdio(started.runtime, { stdin: io.toServer, stdout: io.toClient }),
    ).rejects.toThrow(/closed/);
  });

  it('skips a line that is not JSON-RPC and keeps serving', async () => {
    started = await startServer({ dryRun: true, log: () => {} });
    const io = pipes();
    const served = serveStdio(started.runtime, { stdin: io.toServer, stdout: io.toClient });
    io.toServer.write('this is not json\n');
    const client = clientFor('legacy');
    await client.connect(io.clientTransport());
    expect((await client.listTools()).tools).toHaveLength(TOOL_NAMES.length);
    io.toServer.end();
    await served;
    await client.close();
    for (const line of io.lines()) expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
  });
});

describe('redirectConsole', () => {
  it('sends console.log, console.info and console.debug to the writer until restored', () => {
    const original = { log: console.log, info: console.info, debug: console.debug };
    const written: string[] = [];
    const restore = redirectConsole((text) => written.push(text));
    try {
      console.log('one', 2);
      console.info('three %s', 'four');
      console.debug({ five: 5 });
    } finally {
      restore();
    }
    expect(written).toEqual(['one 2\n', 'three four\n', '{ five: 5 }\n']);
    expect(console.log).toBe(original.log);
    expect(console.info).toBe(original.info);
    expect(console.debug).toBe(original.debug);
  });

  it('leaves a method alone when something else replaced it in the meantime', () => {
    const original = console.log;
    const restore = redirectConsole(() => {});
    const other = () => {};
    console.log = other;
    restore();
    expect(console.log).toBe(other);
    console.log = original;
  });
});
