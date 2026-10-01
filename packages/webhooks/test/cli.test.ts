import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type CliIo, run } from '../src/cli/run.js';
import { WEBHOOK_EVENT_NAMES } from '../src/events/names.js';
import { toWebhookEvents } from '../src/events/split.js';
import type { WebhookEvent } from '../src/events/types.js';
import { verifySignature } from '../src/signature.js';
import { WebhookSimulator } from '../src/simulator/simulator.js';

const SECRET = 'cli-secret-7d1f0c';
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/** An in-memory `io` for `run()`: what was written, and the environment given. */
function memoryIo(env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    env,
    stdout: { write: (text: string) => out.push(text) },
    stderr: { write: (text: string) => err.push(text) },
  };
  return { io, stdout: () => out.join(''), stderr: () => err.join('') };
}

/**
 * A local endpoint that checks signatures with {@link SECRET} and records the
 * events of every verified POST. `/unauthorized` always answers 401.
 */
let server: Server;
let url: string;
const events: WebhookEvent[] = [];
let posts = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      posts += 1;
      const body = Buffer.concat(chunks);
      const header = req.headers['x-hub-signature-256'];
      const signature = typeof header === 'string' ? header : undefined;
      if (req.url === '/unauthorized' || !verifySignature(body, signature, SECRET).ok) {
        res.writeHead(401).end('invalid signature');
        return;
      }
      events.push(...toWebhookEvents(JSON.parse(body.toString('utf8'))).events);
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  events.length = 0;
  posts = 0;
  vi.unstubAllGlobals();
});

describe('myna-webhooks send', () => {
  it('sends one message.text with the given text and prints its status', async () => {
    const { io, stdout, stderr } = memoryIo();
    const code = await run(
      ['send', 'message.text', '--url', url, '--app-secret', SECRET, '--text', 'hi'],
      io,
    );
    expect(code).toBe(0);
    expect(events.map((event) => event.name)).toEqual(['message.text']);
    expect(events[0]).toMatchObject({ text: 'hi', message: { text: { body: 'hi' } } });
    expect(stdout()).toBe('message.text: 200\n');
    expect(stderr()).toBe('');
  });

  it('reads the secret from MYNA_APP_SECRET', async () => {
    const { io } = memoryIo({ MYNA_APP_SECRET: SECRET });
    expect(await run(['send', 'status.read', '--url', url], io)).toBe(0);
    expect(events.map((event) => event.name)).toEqual(['status.read']);
  });

  it('prefers --app-secret over MYNA_APP_SECRET', async () => {
    const { io } = memoryIo({ MYNA_APP_SECRET: 'stale-secret' });
    expect(await run(['send', 'status.read', '--url', url, '--app-secret', SECRET], io)).toBe(0);
  });

  it('takes the builder input from --input', async () => {
    const { io } = memoryIo({ MYNA_APP_SECRET: SECRET });
    expect(await run(['send', 'message.text', '--url', url, '--input', '{"body":"x"}'], io)).toBe(
      0,
    );
    expect(events[0]).toMatchObject({ message: { text: { body: 'x' } } });
  });

  it('sets the sender and id of a message, and the recipient and message of a status', async () => {
    const { io } = memoryIo({ MYNA_APP_SECRET: SECRET });
    const flags = ['--from', '447700900123', '--message-id', 'wamid.cli'];
    expect(await run(['send', 'message.image', '--url', url, ...flags], io)).toBe(0);
    expect(await run(['send', 'status.delivered', '--url', url, ...flags], io)).toBe(0);
    expect(events[0]).toMatchObject({ message: { id: 'wamid.cli', from: '447700900123' } });
    expect(events[1]).toMatchObject({
      update: { id: 'wamid.cli', recipient_id: '447700900123' },
    });
  });

  it('exits 1 when the endpoint answers 401, and shows the answer', async () => {
    const { io, stdout } = memoryIo({ MYNA_APP_SECRET: SECRET });
    const code = await run(
      ['send', 'message.text', '--url', url.replace('/webhook', '/unauthorized')],
      io,
    );
    expect(code).toBe(1);
    expect(stdout()).toBe('message.text: 401 invalid signature\n');
  });

  it('exits 1 when signed with a secret the endpoint does not know', async () => {
    const { io } = memoryIo({ MYNA_APP_SECRET: 'another-secret' });
    expect(await run(['send', 'message.text', '--url', url], io)).toBe(1);
  });

  it('exits 1 on a network error', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const { io, stderr } = memoryIo({ MYNA_APP_SECRET: SECRET });
    expect(await run(['send', 'message.text', '--url', `http://127.0.0.1:${port}/`], io)).toBe(1);
    expect(stderr()).toMatch(/^myna-webhooks: .+\n$/);
  });

  it('exits 2 without sending when the host is not loopback, unless --allow-remote', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const remote = ['send', 'message.text', '--url', 'https://hooks.example.com/webhook'];

    const refused = memoryIo({ MYNA_APP_SECRET: SECRET });
    expect(await run(remote, refused.io)).toBe(2);
    expect(refused.stderr()).toContain('--allow-remote');
    expect(fetch).not.toHaveBeenCalled();

    const allowed = memoryIo({ MYNA_APP_SECRET: SECRET });
    expect(await run([...remote, '--allow-remote'], allowed.io)).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no secret', ['send', 'message.text', '--url', 'URL'], {}, /MYNA_APP_SECRET/],
    ['no url', ['send', 'message.text'], { MYNA_APP_SECRET: SECRET }, /--url/],
    ['a bad url', ['send', 'message.text', '--url', 'nope'], { MYNA_APP_SECRET: SECRET }, /--url/],
    [
      'an unknown event',
      ['send', 'message.nope', '--url', 'URL'],
      { MYNA_APP_SECRET: SECRET },
      /message\.nope/,
    ],
    ['no event', ['send', '--url', 'URL'], { MYNA_APP_SECRET: SECRET }, /event name/],
    [
      'input that is not an object',
      ['send', 'message.text', '--url', 'URL', '--input', '[1]'],
      { MYNA_APP_SECRET: SECRET },
      /--input/,
    ],
    [
      'input that is not JSON',
      ['send', 'message.text', '--url', 'URL', '--input', '{body'],
      { MYNA_APP_SECRET: SECRET },
      /--input/,
    ],
    [
      'a sender with a plus',
      ['send', 'message.text', '--url', 'URL', '--from', '+15550001111'],
      { MYNA_APP_SECRET: SECRET },
      /--from/,
    ],
    [
      '--text on another event',
      ['send', 'status.read', '--url', 'URL', '--text', 'hi'],
      { MYNA_APP_SECRET: SECRET },
      /--text/,
    ],
    [
      '--from on a template event',
      ['send', 'template.status', '--url', 'URL', '--from', '1555'],
      { MYNA_APP_SECRET: SECRET },
      /--from/,
    ],
    [
      'a replay option',
      ['send', 'message.text', '--url', 'URL', '--timing', 'recorded'],
      { MYNA_APP_SECRET: SECRET },
      /--timing/,
    ],
    ['an unknown option', ['send', 'message.text', '--nope'], { MYNA_APP_SECRET: SECRET }, /nope/],
  ])('exits 2 with usage on stderr for %s', async (_, argv, env, problem) => {
    const { io, stdout, stderr } = memoryIo(env);
    const code = await run(
      argv.map((arg) => (arg === 'URL' ? url : arg)),
      io,
    );
    expect(code).toBe(2);
    expect(stderr()).toMatch(problem);
    expect(stderr()).toContain('Usage:');
    expect(stdout()).toBe('');
    expect(posts).toBe(0);
  });
});

describe('myna-webhooks replay', () => {
  let dir: string;
  const source = new WebhookSimulator({ appSecret: 'recorded-with-another-secret' });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'myna-cli-replay-'));
    const files = {
      '2-status.json': source.build('status.sent'),
      '1-text.json': source.build('message.text'),
      '3-error.json': source.build('platform.error'),
    };
    for (const [name, body] of Object.entries(files)) {
      await writeFile(
        join(dir, name),
        JSON.stringify({ meta: { recordedOn: '2026-09-30' }, body }),
      );
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('delivers every file of a directory in name order, re-signed', async () => {
    const { io, stdout } = memoryIo({ MYNA_APP_SECRET: SECRET });
    expect(await run(['replay', dir, '--url', url], io)).toBe(0);
    expect(events.map((event) => event.name)).toEqual([
      'message.text',
      'status.sent',
      'platform.error',
    ]);
    expect(stdout().trim().split('\n')).toEqual([
      `${join(dir, '1-text.json')}: 200`,
      `${join(dir, '2-status.json')}: 200`,
      `${join(dir, '3-error.json')}: 200`,
    ]);
  });

  it('takes several paths and the timing options', async () => {
    const { io } = memoryIo({ MYNA_APP_SECRET: SECRET });
    const args = ['replay', join(dir, '3-error.json'), join(dir, '1-text.json'), '--url', url];
    const timing = ['--timing', 'recorded', '--speed', '4', '--max-delay', '10'];
    expect(await run([...args, ...timing], io)).toBe(0);
    expect(events.map((event) => event.name)).toEqual(['platform.error', 'message.text']);
  });

  it('exits 1 when a delivery is refused', async () => {
    const { io } = memoryIo({ MYNA_APP_SECRET: SECRET });
    const target = url.replace('/webhook', '/unauthorized');
    expect(await run(['replay', dir, '--url', target], io)).toBe(1);
    expect(posts).toBe(3);
  });

  it.each([
    ['no paths', ['replay', '--url', 'URL'], /at least one/],
    ['a missing path', ['replay', 'DIR/missing', '--url', 'URL'], /missing/],
    ['a bad timing', ['replay', 'DIR', '--url', 'URL', '--timing', 'fast'], /--timing/],
    ['a bad speed', ['replay', 'DIR', '--url', 'URL', '--speed', '0'], /--speed/],
    ['a bad max delay', ['replay', 'DIR', '--url', 'URL', '--max-delay', '-5'], /--max-delay/],
    ['a send option', ['replay', 'DIR', '--url', 'URL', '--text', 'hi'], /--text/],
  ])('exits 2 for %s', async (_, argv, problem) => {
    const { io, stderr } = memoryIo({ MYNA_APP_SECRET: SECRET });
    const args = argv.map((arg) => arg.replace('URL', url).replace('DIR', dir));
    expect(await run(args, io)).toBe(2);
    expect(stderr()).toMatch(problem);
    expect(posts).toBe(0);
  });
});

describe('myna-webhooks events, help and usage', () => {
  it('lists every event name', async () => {
    const { io, stdout } = memoryIo();
    expect(await run(['events'], io)).toBe(0);
    expect(stdout()).toBe(`${WEBHOOK_EVENT_NAMES.join('\n')}\n`);
  });

  it('prints the usage for --help, -h and help', async () => {
    for (const argv of [['--help'], ['-h'], ['help'], ['send', '--help']]) {
      const { io, stdout, stderr } = memoryIo();
      expect(await run(argv, io)).toBe(0);
      expect(stdout()).toContain('myna-webhooks send <event-name>');
      expect(stdout()).toContain('MYNA_APP_SECRET');
      expect(stderr()).toBe('');
    }
  });

  it('exits 2 with no command or an unknown one', async () => {
    for (const argv of [[], ['deliver'], ['events', 'extra'], ['events', '--url', 'x']]) {
      const { io, stderr } = memoryIo();
      expect(await run(argv, io)).toBe(2);
      expect(stderr()).toContain('Usage:');
    }
  });

  it('never writes the secret, whatever goes wrong', async () => {
    const outputs: string[] = [];
    const attempts: Array<[string[], Record<string, string>]> = [
      [['send', 'message.text', '--url', url, '--app-secret', SECRET], {}],
      [
        ['send', 'message.text', '--url', url.replace('/webhook', '/unauthorized')],
        { MYNA_APP_SECRET: SECRET },
      ],
      [['send', 'message.text', `--app-secret=${SECRET}`, '--bogus'], {}],
      [['send', 'message.text', '--url', 'https://example.com', '--app-secret', SECRET], {}],
      [['replay', '--url', url, '--app-secret', SECRET], {}],
      [[SECRET, '--app-secret', SECRET], {}],
      [['send', 'message.text', '--url', url, '--input', SECRET], { MYNA_APP_SECRET: SECRET }],
    ];
    for (const [argv, env] of attempts) {
      const { io, stdout, stderr } = memoryIo(env);
      await run(argv, io);
      outputs.push(stdout(), stderr());
    }
    expect(outputs.join('\n')).not.toContain(SECRET);
  });

  it('keeps the usage readable when --app-secret is missing its value', async () => {
    const { io, stderr } = memoryIo();
    expect(await run(['send', 'message.text', '--app-secret', '--url', url], io)).toBe(2);
    expect(stderr()).toContain('--app-secret');
    expect(stderr()).toContain('--url <url>');
  });
});

describe('the built bin', () => {
  /** Run `node dist/cli.js` with `args`, and collect its exit code and output. */
  function bin(args: string[], env: Record<string, string>) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        env: { PATH: process.env.PATH ?? '', ...env },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }

  it('runs from dist/cli.js with a shebang and sends a signed webhook', async (context) => {
    if (!existsSync(CLI)) {
      if (process.env.MYNA_REQUIRE_BUILD === '1') {
        throw new Error('dist/cli.js is missing: run pnpm build first');
      }
      context.skip('dist/cli.js is missing: run pnpm build to test the built bin');
    }
    expect((await readFile(CLI, 'utf8')).split('\n')[0]).toBe('#!/usr/bin/env node');
    const listed = await bin(['events'], {});
    expect(listed.code).toBe(0);
    expect(listed.stdout.trim().split('\n')).toEqual([...WEBHOOK_EVENT_NAMES]);

    const sent = await bin(['send', 'message.text', '--url', url, '--text', 'from the bin'], {
      MYNA_APP_SECRET: SECRET,
    });
    expect(sent).toMatchObject({ code: 0, stdout: 'message.text: 200\n', stderr: '' });
    expect(events[0]).toMatchObject({ message: { text: { body: 'from the bin' } } });

    const usage = await bin(['send', 'message.text', '--url', url], {});
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain('MYNA_APP_SECRET');
  });
});
