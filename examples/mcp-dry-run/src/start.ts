/**
 * The Myna MCP server in dry-run mode, driven the way an editor or an agent
 * drives it: the MCP SDK's client starts `myna-mcp --dry-run` as a child
 * process, talks to it over stdio, lists its tools and calls a few of them. The
 * dry run answers every call from an in-process fake Graph API, so no Meta
 * account is needed and nothing leaves the machine.
 *
 * Run it with `pnpm --filter ./examples/mcp-dry-run start`, after `pnpm build`.
 * It exits 1 when any call returns an error result.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type CallToolResult, Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';

/** The only number the server may send to: the allow list holds it alone. */
const RECIPIENT = '15550001111';

/** What {@link main} reports. */
export interface Summary {
  /** How many tools the server lists. */
  readonly tools: number;
  /** Whether `doctor` found the configuration usable. */
  readonly doctorOk: boolean;
  /** The id the fake gave the text message. */
  readonly messageId: string | undefined;
  /** The templates `list_templates` returned, by name. */
  readonly templates: ReadonlyArray<string>;
  /** The calls that returned an error result, with their summaries. */
  readonly failures: ReadonlyArray<string>;
  /** What the server wrote to stderr: its start line and one line per call. */
  readonly serverLog: ReadonlyArray<string>;
}

/** Options for {@link main}. */
export interface MainOptions {
  /** Where the lines go. Default `console.log`. */
  readonly log?: (line: string) => void;
  /** The CLI to start. Default: the one in the built `@mynakit/mcp`. */
  readonly cli?: string;
  /** The number `send_text` sends to. Default: the one number on the allow list. */
  readonly to?: string;
}

/**
 * The CLI of the built `@mynakit/mcp`, `dist/cli.js`. The package's `myna-mcp`
 * bin is linked only once the package is built, so the example runs the file
 * with node instead.
 */
export function cliPath(): string {
  return fileURLToPath(new URL('cli.js', import.meta.resolve('@mynakit/mcp')));
}

/** Start the server, call `doctor`, `send_text`, `list_templates` and `simulate_build`, and report. */
export async function main(options: MainOptions = {}): Promise<Summary> {
  const log = options.log ?? console.log;
  const cli = options.cli ?? cliPath();
  if (!existsSync(cli)) throw new Error(`${cli} is missing: run pnpm build first`);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, '--dry-run'],
    env: { ...getDefaultEnvironment(), MYNA_MCP_ALLOWED_RECIPIENTS: RECIPIENT },
    stderr: 'pipe',
  });
  const stderr: Buffer[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  const client = new Client(
    { name: 'myna-mcp-dry-run-example', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  const failures: string[] = [];

  /** Call a tool and print its summary, the first content block of every result. */
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = result.content[0];
    const summary = first?.type === 'text' ? first.text : '(no summary)';
    if (result.isError === true) {
      failures.push(`${name}: ${summary}`);
      log(`${name} failed: ${summary}`);
    } else {
      log(`${name}: ${summary}`);
    }
    return result.isError === true ? undefined : (result.structuredContent ?? {});
  };

  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    log(`The server lists ${tools.length} tools, from ${tools[0]?.name} to ${tools.at(-1)?.name}.`);

    const doctor = (await call('doctor', {})) as { ok?: boolean } | undefined;

    const sent = (await call('send_text', {
      to: options.to ?? RECIPIENT,
      body: 'Hello from the dry run',
    })) as { messageId?: string } | undefined;
    if (sent?.messageId !== undefined) log(`  message id: ${sent.messageId}`);

    const listed = (await call('list_templates', {})) as
      | { templates?: ReadonlyArray<{ name: string }> }
      | undefined;
    const templates = (listed?.templates ?? []).map((template) => template.name);
    if (templates.length > 0) log(`  templates: ${templates.join(', ')}`);

    await call('simulate_build', { event: 'message.text', input: { body: 'Hi there' } });

    return {
      tools: tools.length,
      doctorOk: doctor?.ok === true,
      messageId: sent?.messageId,
      templates,
      failures,
      serverLog: Buffer.concat(stderr).toString('utf8').split('\n').filter(Boolean),
    };
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  try {
    const summary = await main();
    console.log('');
    console.log('Server log (stderr):');
    for (const line of summary.serverLog) console.log(`  ${line}`);
    process.exitCode = summary.failures.length === 0 && summary.doctorOk ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
