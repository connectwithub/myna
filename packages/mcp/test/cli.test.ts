import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { PassThrough } from 'node:stream';
import {
  Client,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CliIo,
  type CliProcess,
  helpText,
  main,
  run,
  type ShutdownSignal,
  usageText,
} from '../src/cli/run.js';
import { CONFIG_SETTINGS } from '../src/config.js';
import { MYNA_MCP_DEFAULTS } from '../src/defaults.js';
import { TOOL_NAMES } from '../src/names.js';
import { StdioServerTransport } from '../src/sdk.js';
import { startServer } from '../src/server.js';
import { PACKAGE_VERSION } from '../src/version.js';
import { dryRunEnv, type Env, liveEnv } from './support/env.js';
import {
  APP_SECRET_CANARY,
  expectNoSecrets,
  HTTP_TOKEN_CANARY,
  TOKEN_CANARY,
} from './support/secrets.js';

/** Every secret canary set the way a user would set them: in the environment. */
const SECRETS: Env = {
  WHATSAPP_TOKEN: TOKEN_CANARY,
  MYNA_APP_SECRET: APP_SECRET_CANARY,
  MYNA_MCP_HTTP_TOKEN: HTTP_TOKEN_CANARY,
};

/** An in-memory `CliIo`, with what the CLI wrote and a way to deliver signals. */
function memoryIo(env: Env) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const out: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk));
  const err: string[] = [];
  const signals = new EventEmitter();
  const io: CliIo = {
    env,
    stdin,
    stdout,
    stderr: {
      write: (text: string) => {
        err.push(text);
        return true;
      },
    },
    signals: {
      on: (signal, listener) => signals.on(signal, listener),
      off: (signal, listener) => signals.off(signal, listener),
    },
  };
  return {
    io,
    /** Ends the CLI's input, as a client closing the pipe does. */
    endInput: () => stdin.end(),
    stdout: () => Buffer.concat(out).toString('utf8'),
    stderr: () => err.join(''),
    signal: (signal: ShutdownSignal) => signals.emit(signal),
    listeners: () => signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'),
    /** A client transport over stdin and stdout. */
    clientTransport: () => new StdioServerTransport(stdout, stdin) as unknown as Transport,
  };
}

/** A `CliProcess` over {@link memoryIo}, with `myna-mcp` and `args` as its arguments. */
function memoryProcess(env: Env, args: ReadonlyArray<string>) {
  const cli = memoryIo(env);
  const proc: CliProcess = {
    ...cli.io,
    on: (signal, listener) => cli.io.signals.on(signal, listener),
    off: (signal, listener) => cli.io.signals.off(signal, listener),
    argv: ['node', 'myna-mcp', ...args],
    exitCode: undefined,
    exit: vi.fn(),
  };
  return { ...cli, proc };
}

/**
 * Make every server's `close()` do its work and then never resolve, as a close
 * stuck on a connection would. Returns the function that undoes it.
 */
async function makeCloseHang(): Promise<() => void> {
  const probe = await startServer({ dryRun: true, log: () => {} });
  await probe.server.close();
  const prototype = Object.getPrototypeOf(probe.server) as { close(): Promise<void> };
  const close = prototype.close;
  const stuck: Array<() => void> = [];
  const spy = vi.spyOn(prototype, 'close').mockImplementation(async function (this: unknown) {
    await close.call(this);
    await new Promise<void>((resolve) => stuck.push(resolve));
  });
  return () => {
    spy.mockRestore();
    for (const release of stuck) release();
  };
}

/** Resolve once `read()` matches `pattern`, polling. */
async function waitFor(read: () => string, pattern: RegExp, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const match = pattern.exec(read());
    if (match) return match[1] ?? match[0];
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${pattern}: ${read()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('myna-mcp --help and --version', () => {
  it('prints every flag and every variable of the configuration table, and exits 0', async () => {
    for (const argv of [['--help'], ['-h']]) {
      const cli = memoryIo(SECRETS);
      expect(await run(argv, cli.io)).toBe(0);
      const text = cli.stdout();
      expect(text).toBe(helpText());
      for (const setting of CONFIG_SETTINGS) {
        if (setting.env !== undefined) expect(text).toContain(setting.env);
        if (setting.flag !== undefined) expect(text).toContain(setting.flag);
      }
      expect(text).toContain('--version');
      expect(text).toContain('Exit codes');
      expect(cli.stderr()).toBe('');
      expectNoSecrets(text);
    }
  });

  it('marks the secrets as environment-only, and gives them no flag', () => {
    const text = helpText();
    for (const name of ['WHATSAPP_TOKEN', 'MYNA_APP_SECRET', 'MYNA_MCP_HTTP_TOKEN']) {
      expect(text).toContain(`${name} (secret: environment only)`);
    }
    expect(text).not.toMatch(/--(?:access-)?token\b|--app-secret|--http-token/);
  });

  it('prints the package version and exits 0', async () => {
    const cli = memoryIo({});
    expect(await run(['--version'], cli.io)).toBe(0);
    expect(cli.stdout()).toBe(`${PACKAGE_VERSION}\n`);
  });

  it('lists every flag in the synopsis, with the HTTP flags under --http', () => {
    const usage = usageText();
    for (const setting of CONFIG_SETTINGS) {
      if (setting.flag !== undefined) expect(usage).toContain(setting.flag);
    }
    expect(usage).toContain('[--http [--host <loopback>] [--port <n>] [--path <p>]]');
    for (const line of usage.split('\n')) expect(line.length).toBeLessThanOrEqual(88);
  });
});

describe('myna-mcp usage and configuration errors', () => {
  it('exits 2 on an unknown flag, with the usage on stderr', async () => {
    const cli = memoryIo(dryRunEnv());
    expect(await run(['--nope'], cli.io)).toBe(2);
    expect(cli.stderr()).toContain('Unknown option --nope');
    expect(cli.stderr()).toContain('Usage:');
    expect(cli.stdout()).toBe('');
  });

  it.each(['--token', '--access-token', '--app-secret', '--http-token'])(
    'refuses %s whatever its value, and never repeats it',
    async (flag) => {
      for (const argv of [[`${flag}=${TOKEN_CANARY}`], [flag, TOKEN_CANARY]]) {
        const cli = memoryIo(dryRunEnv());
        expect(await run(['--dry-run', ...argv], cli.io)).toBe(2);
        expect(cli.stderr()).toContain('secrets come from the environment only');
        expectNoSecrets(cli.stderr());
        expectNoSecrets(cli.stdout());
      }
    },
  );

  it('exits 2 in live mode without WHATSAPP_TOKEN, naming it', async () => {
    const cli = memoryIo({ WHATSAPP_PHONE_NUMBER_ID: '100000000000001' });
    expect(await run([], cli.io)).toBe(2);
    expect(cli.stderr()).toContain('WHATSAPP_TOKEN');
  });

  it('exits 2 for a host that is not loopback', async () => {
    const cli = memoryIo(dryRunEnv());
    expect(await run(['--http', '--host', '0.0.0.0'], cli.io)).toBe(2);
    expect(cli.stderr()).toContain('127.0.0.1, ::1 or localhost');
  });

  it('exits 2 for HTTP in live mode without MYNA_MCP_HTTP_TOKEN, naming it', async () => {
    const cli = memoryIo(liveEnv());
    expect(await run(['--http', '--port', '0'], cli.io)).toBe(2);
    expect(cli.stderr()).toContain('MYNA_MCP_HTTP_TOKEN');
    expectNoSecrets(cli.stderr());
  });

  it('exits 2 when the root is not an existing directory', async () => {
    const cli = memoryIo(dryRunEnv({ MYNA_MCP_ROOT: '/no/such/directory/for/myna' }));
    expect(await run([], cli.io)).toBe(2);
    expect(cli.stderr()).toContain('root');
  });

  it('exits 1 when the HTTP port is in use', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const { port } = blocker.address() as { port: number };
    try {
      const cli = memoryIo(dryRunEnv(SECRETS));
      expect(await run(['--http', '--port', String(port)], cli.io)).toBe(1);
      expect(cli.stderr()).toContain('in use');
      expect(cli.listeners()).toBe(0);
      expectNoSecrets(cli.stderr());
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});

describe('myna-mcp start line', () => {
  it('counts phone numbers and business-scoped user ids together, as recipients', async () => {
    const cli = memoryIo({
      ...SECRETS,
      MYNA_MCP_ALLOWED_RECIPIENTS: '15550001111, US.abc123 ,GB.ENT.xyz789',
    });
    const exit = run(['--dry-run'], cli.io);
    const client = new Client(
      { name: 'cli-test-client', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(cli.clientTransport());
    const sent = await client.callTool({
      name: 'send_text',
      arguments: { recipient: 'US.abc123', body: 'Hello from the CLI test' },
    });
    expect(sent.isError).not.toBe(true);
    const refused = await client.callTool({
      name: 'send_text',
      arguments: { recipient: 'US.other', body: 'Hello' },
    });
    expect(refused.isError).toBe(true);
    cli.endInput();
    expect(await exit).toBe(0);
    await client.close();
    expect(cli.stderr().split('\n')[0]).toContain('allow list of 3 recipients');
  });
});

describe('myna-mcp over stdio', () => {
  it('serves until the input ends, then exits 0, with only MCP messages on stdout', async () => {
    const cli = memoryIo({ ...SECRETS, MYNA_MCP_ALLOWED_RECIPIENTS: '15550001111' });
    const exit = run(['--dry-run'], cli.io);

    const client = new Client(
      { name: 'cli-test-client', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(cli.clientTransport());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    const sent = await client.callTool({
      name: 'send_text',
      arguments: { to: '15550001111', body: 'Hello from the CLI test' },
    });
    expect(sent.isError).not.toBe(true);

    // A stray log line while serving goes to stderr, never into the message stream.
    console.log('a stray log line');

    cli.endInput();
    expect(await exit).toBe(0);
    await client.close();

    const lines = cli.stdout().split('\n').filter(Boolean);
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
    expect(cli.stdout()).not.toContain('a stray log line');
    expect(cli.stderr()).toContain('a stray log line');

    const start = cli.stderr().split('\n')[0] ?? '';
    expect(start).toMatch(/^myna-mcp info: myna-mcp \S+ serving stdio in dry-run mode/);
    expect(start).toContain('allow list of 1 recipient');
    expect(start).toContain('toolsets messages, media, templates, account, simulator');
    expect(cli.stderr()).toContain('input ended; shutting down');
    expect(cli.listeners()).toBe(0);
    expectNoSecrets(cli.stderr());
    expectNoSecrets(cli.stdout());
  });

  it('closes and exits 0 on SIGTERM while the input is still open', async () => {
    const cli = memoryIo(dryRunEnv());
    const exit = run([], cli.io);
    await waitFor(cli.stderr, /serving stdio/);
    expect(cli.listeners()).toBe(2);

    const startedAt = Date.now();
    cli.signal('SIGTERM');
    expect(await exit).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(cli.stderr()).toContain('SIGTERM; shutting down');
    expect(cli.listeners()).toBe(0);
  });

  it('warns about an unknown MYNA_MCP_ variable and still serves', async () => {
    const cli = memoryIo(dryRunEnv({ MYNA_MCP_TOOLSET: 'messages' }));
    const exit = run([], cli.io);
    await waitFor(cli.stderr, /serving stdio/);
    cli.endInput();
    expect(await exit).toBe(0);
    expect(cli.stderr()).toContain('myna-mcp warn: MYNA_MCP_TOOLSET is not a myna-mcp setting');
  });

  it('serves only the toolsets asked for', async () => {
    const cli = memoryIo(dryRunEnv());
    const exit = run(['--toolsets', 'account'], cli.io);
    const client = new Client({ name: 'cli-test-client', version: '0.0.0' });
    await client.connect(cli.clientTransport());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'doctor',
      'get_phone_number',
      'get_business_profile',
    ]);
    cli.signal('SIGINT');
    expect(await exit).toBe(0);
    await client.close();
    expect(cli.stderr()).toContain('toolsets account (3 tools)');
  });
});

describe('myna-mcp --http', () => {
  it('serves on a loopback port until SIGINT, then exits 0', async () => {
    const cli = memoryIo(dryRunEnv(SECRETS));
    const exit = run(['--http', '--port', '0'], cli.io);
    const url = await waitFor(
      cli.stderr,
      /serving (http:\/\/127\.0\.0\.1:\d+\/mcp) in dry-run mode/,
    );
    expect(cli.stderr()).toContain('bearer token required');

    const client = new Client({ name: 'cli-test-client', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: `Bearer ${HTTP_TOKEN_CANARY}` } },
      }),
    );
    expect((await client.listTools()).tools).toHaveLength(TOOL_NAMES.length);
    await client.close();

    cli.signal('SIGINT');
    expect(await exit).toBe(0);
    expect(cli.stderr()).toContain('SIGINT; shutting down');
    expect(cli.stdout()).toBe('');
    expect(cli.listeners()).toBe(0);
    await expect(fetch(url, { method: 'POST', body: '{}' })).rejects.toThrow();
    expectNoSecrets(cli.stderr());
  });

  it('serves a custom path, without a token in a dry run', async () => {
    const cli = memoryIo(dryRunEnv());
    const exit = run(['--http', '--port', '0', '--path', '/tools'], cli.io);
    const url = await waitFor(cli.stderr, /serving (http:\/\/\S+) in/);
    expect(new URL(url).pathname).toBe('/tools');
    expect(cli.stderr()).toContain('no bearer token');
    cli.signal('SIGTERM');
    expect(await exit).toBe(0);
  });
});

describe('the myna-mcp entry point', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sets the exit code, and arms an exit after the shutdown budget that does not hold the process', async () => {
    const { proc, stdout } = memoryProcess({}, ['--version']);
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    await main(proc);
    expect(proc.exitCode).toBe(0);
    expect(stdout()).toBe(`${PACKAGE_VERSION}\n`);

    const index = setTimer.mock.calls.findIndex(
      ([, delay]) => delay === MYNA_MCP_DEFAULTS.shutdownTimeoutMs,
    );
    expect(index).toBeGreaterThanOrEqual(0);
    const timer = setTimer.mock.results[index]?.value as NodeJS.Timeout;
    clearTimeout(timer);
    expect(timer.hasRef()).toBe(false);
    expect(proc.exit).not.toHaveBeenCalled();
    const fire = setTimer.mock.calls[index]?.[0] as () => void;
    fire();
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  it('exits 1 when closing overruns the shutdown budget, and ends the process one budget later', async () => {
    const release = await makeCloseHang();
    try {
      const { proc, signal, stderr } = memoryProcess(dryRunEnv(), []);
      const done = main(proc);
      await waitFor(stderr, /serving stdio/);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      signal('SIGTERM');
      await vi.advanceTimersByTimeAsync(MYNA_MCP_DEFAULTS.shutdownTimeoutMs);
      await done;
      expect(proc.exitCode).toBe(1);
      expect(stderr()).toContain(
        `shutdown took longer than ${MYNA_MCP_DEFAULTS.shutdownTimeoutMs} ms`,
      );

      expect(proc.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(MYNA_MCP_DEFAULTS.shutdownTimeoutMs);
      expect(proc.exit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      release();
    }
  });

  it('exits 1 with a redacted message when run throws', async () => {
    const { proc, stderr } = memoryProcess({ WHATSAPP_TOKEN: TOKEN_CANARY }, ['--version']);
    proc.stdout.write = () => {
      throw new Error(`stdout is gone, and so is ${TOKEN_CANARY}`);
    };
    await main(proc);
    expect(proc.exitCode).toBe(1);
    expect(stderr()).toBe('myna-mcp: stdout is gone, and so is [redacted]\n');
  });
});
