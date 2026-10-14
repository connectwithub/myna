import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type CallToolResult, Client, type Transport } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PROMPT_NAMES, RESOURCE_URIS, TOOL_NAMES } from '../src/names.js';
import { StdioServerTransport } from '../src/sdk.js';
import { APP_SECRET_CANARY, expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';
import { startWebhookTarget, type WebhookTarget } from './support/webhook-target.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const BUILT = existsSync(CLI);
const BUILD_REQUIRED = process.env.MYNA_REQUIRE_BUILD === '1';
const RECIPIENT = '15550001111';

/** The child's environment: the SDK's safe defaults, a dry run, and secrets it must never print. */
const ENV: Record<string, string> = {
  ...getDefaultEnvironment(),
  MYNA_MCP_DRY_RUN: '1',
  MYNA_APP_SECRET: APP_SECRET_CANARY,
  MYNA_MCP_ALLOWED_RECIPIENTS: RECIPIENT,
  WHATSAPP_TOKEN: TOKEN_CANARY,
};

/** Resolve with the exit code once the child exits, or reject after `timeoutMs`. */
function exitOf(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no exit within ${timeoutMs} ms`)), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

const title = BUILT
  ? 'myna-mcp as a child process over stdio'
  : 'myna-mcp as a child process over stdio (skipped: dist/cli.js is missing, run pnpm build)';

describe.skipIf(!BUILT && !BUILD_REQUIRED)(title, () => {
  beforeAll(() => {
    if (!BUILT) {
      throw new Error(`${CLI} is missing: run "pnpm --filter @mynakit/mcp build" first`);
    }
  });

  let target: WebhookTarget | undefined;
  let child: ChildProcess | undefined;
  afterEach(async () => {
    await target?.close();
    target = undefined;
    if (child !== undefined && child.exitCode === null) child.kill('SIGKILL');
    child = undefined;
  });

  it('lists its surface, answers doctor and send_text, builds and delivers a webhook', async () => {
    target = await startWebhookTarget({ appSecret: APP_SECRET_CANARY });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI],
      env: ENV,
      stderr: 'pipe',
    });
    const stderr: Buffer[] = [];
    transport.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    const errors: Error[] = [];
    const client = new Client(
      { name: 'e2e-test-client', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    client.onerror = (error) => errors.push(error);
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe('modern');

    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    const resources = (await client.listResources()).resources;
    expect(resources.map((resource) => resource.uri)).toEqual([...RESOURCE_URIS]);
    const prompts = (await client.listPrompts()).prompts;
    expect(prompts.map((prompt) => prompt.name)).toEqual([...PROMPT_NAMES]);

    const doctor = (await client.callTool({ name: 'doctor', arguments: {} })) as CallToolResult;
    expect(doctor.isError).not.toBe(true);
    expect(doctor.structuredContent).toMatchObject({ mode: 'dry_run', ok: true });

    const sent = (await client.callTool({
      name: 'send_text',
      arguments: { to: RECIPIENT, body: 'Hello from the end-to-end test' },
    })) as CallToolResult;
    expect(sent.isError).not.toBe(true);
    expect((sent.structuredContent as { messageId?: string }).messageId).toMatch(/^wamid\./);

    const event = (await client.callTool({
      name: 'simulate_event',
      arguments: { event: 'message.text', input: { body: 'hi' }, url: target.url },
    })) as CallToolResult;
    expect(event.isError).not.toBe(true);
    expect(event.structuredContent).toMatchObject({ event: 'message.text', status: 200 });
    expect(target.events.map((seen) => seen.name)).toEqual(['message.text']);

    const built = (await client.callTool({
      name: 'simulate_build',
      arguments: { event: 'message.text' },
    })) as CallToolResult;
    expect(built.isError).not.toBe(true);
    expect(built.structuredContent).toMatchObject({ mode: 'dry_run', event: 'message.text' });

    const pid = transport.pid;
    expect(pid).toBeTypeOf('number');
    const closedAt = Date.now();
    await client.close();
    // The client ends stdin and waits up to 2 s before it signals: a faster close means
    // the server shut itself down when its input ended.
    expect(Date.now() - closedAt).toBeLessThan(2_000);
    expect(() => process.kill(pid as number, 0)).toThrow();

    expect(errors).toEqual([]);
    const log = Buffer.concat(stderr).toString('utf8');
    expect(log).toMatch(/myna-mcp info: myna-mcp \S+ serving stdio in dry-run mode/);
    expect(log).toContain('allow list of 1 recipient');
    expectNoSecrets(log);
  });

  it('serves a 2025-era client too', async () => {
    const client = new Client({ name: 'e2e-test-client', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI],
        env: ENV,
        stderr: 'ignore',
      }),
    );
    expect(client.getProtocolEra()).toBe('legacy');
    expect((await client.listTools()).tools).toHaveLength(TOOL_NAMES.length);
    await client.close();
  });

  it('exits 0 when its input ends, and 0 on SIGTERM', async () => {
    for (const ending of ['end of input', 'SIGTERM'] as const) {
      child = spawn(process.execPath, [CLI], { env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
      const { stdin, stdout } = child;
      if (stdin === null || stdout === null) throw new Error('the child has no stdio pipes');
      const stderr: Buffer[] = [];
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

      const client = new Client({ name: 'e2e-test-client', version: '0.0.0' });
      await client.connect(new StdioServerTransport(stdout, stdin) as unknown as Transport);
      expect((await client.listTools()).tools).toHaveLength(TOOL_NAMES.length);

      if (ending === 'SIGTERM') child.kill('SIGTERM');
      else stdin.end();
      expect(await exitOf(child, 5_000)).toBe(0);
      await client.close();

      const log = Buffer.concat(stderr).toString('utf8');
      expect(log).toContain(ending === 'SIGTERM' ? 'SIGTERM; shutting down' : 'input ended');
      expectNoSecrets(log);
    }
  });

  it('exits 2 on a usage error, without starting', async () => {
    child = spawn(process.execPath, [CLI, '--token', TOKEN_CANARY], {
      env: ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => output.push(chunk));
    expect(await exitOf(child, 5_000)).toBe(2);
    const text = Buffer.concat(output).toString('utf8');
    expect(text).toContain('secrets come from the environment only');
    expectNoSecrets(text);
  });
});
