import type { Readable, Writable } from 'node:stream';
import { ValidationError } from '@mynakit/cloud-api';
import {
  CONFIG_SETTINGS,
  type ConfigSetting,
  type ResolvedMynaMcpConfig,
  resolveMynaMcpConfig,
  SECRET_VARIABLES,
} from '../config.js';
import { MYNA_MCP_DEFAULTS } from '../defaults.js';
import { createRedactor, type Redactor } from '../safety/redact.js';
import { type MynaServerInfo, type StartedServer, startServer } from '../server.js';
import { serveHttp } from '../transports/http.js';
import { redirectConsole, serveStdio } from '../transports/stdio.js';
import { PACKAGE_VERSION } from '../version.js';

/** The signals the CLI shuts down on. */
export type ShutdownSignal = 'SIGINT' | 'SIGTERM';

/** Where the CLI hears about signals, e.g. `process`. */
export interface SignalSource {
  /** Start listening for `signal`. */
  on(signal: ShutdownSignal, listener: () => void): unknown;
  /** Stop listening for `signal`. */
  off(signal: ShutdownSignal, listener: () => void): unknown;
}

/** Everything the CLI touches outside itself, so tests can run it in process. */
export interface CliIo {
  /** Environment variables. Secrets are read only from here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where MCP messages arrive in stdio mode. */
  readonly stdin: Readable;
  /** Where MCP messages go in stdio mode, and the output of `--help` and `--version`. */
  readonly stdout: Writable;
  /** Where logs, usage and errors go. */
  readonly stderr: { write(text: string): unknown };
  /** SIGINT and SIGTERM. */
  readonly signals: SignalSource;
}

/** The parts of `process` the `myna-mcp` entry point uses, so tests can stand in for it. */
export interface CliProcess extends SignalSource {
  /** The node binary, the script, then the arguments. */
  readonly argv: ReadonlyArray<string>;
  /** Environment variables. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Standard input. */
  readonly stdin: Readable;
  /** Standard output. */
  readonly stdout: Writable;
  /** Standard error. */
  readonly stderr: { write(text: string): unknown };
  /** The code the process exits with. */
  exitCode?: number | string | null | undefined;
  /** End the process now, with `exitCode`. */
  exit(): void;
}

/**
 * The `myna-mcp` entry point: {@link run} with the process's arguments and
 * streams, its result as the exit code (1 when it throws, with the message on
 * stderr, redacted).
 *
 * Once `run` returns, the process should end by itself. In case something
 * still holds it open, such as a socket a client keeps alive or a close that
 * overran the shutdown budget, a timer that does not itself keep the process
 * alive ends it with that code after one more budget (5 s).
 */
export async function main(proc: CliProcess): Promise<void> {
  try {
    proc.exitCode = await run(proc.argv.slice(2), {
      env: proc.env,
      stdin: proc.stdin,
      stdout: proc.stdout,
      stderr: proc.stderr,
      signals: proc,
    });
  } catch (error) {
    const redactor = createRedactor(SECRET_VARIABLES.map((name) => proc.env[name]));
    proc.stderr.write(`myna-mcp: ${redactor.text(messageOf(error))}\n`);
    proc.exitCode = EXIT.failure;
  }
  setTimeout(() => proc.exit(), MYNA_MCP_DEFAULTS.shutdownTimeoutMs).unref();
}

/** The exit codes of `myna-mcp`. */
const EXIT = Object.freeze({ ok: 0, failure: 1, usage: 2 });

/** The flags that only make sense with `--http`, kept together in the synopsis. */
const HTTP_KEYS: ReadonlySet<string> = new Set(['transport', 'httpHost', 'httpPort', 'httpPath']);

/** Width the usage and help text wrap at. */
const WIDTH = 88;

/**
 * Run `myna-mcp` with `argv` (without the node binary and script) and resolve
 * with the exit code: 0 after a clean shutdown, 1 on a runtime failure, 2 on a
 * usage or configuration error.
 *
 * - `--help` (or `-h`) prints the usage and every setting; `--version` prints
 *   the package version. Both go to stdout.
 * - Otherwise the configuration is resolved from `io.env` and the flags, the
 *   server starts, one start line goes to stderr, and it serves stdio until the
 *   input ends, or HTTP on a loopback address with `--http`, until SIGINT or
 *   SIGTERM. A signal closes it within the shutdown budget (5 s); past that,
 *   the code is 1.
 * - Usage and configuration errors print their message and the synopsis to
 *   stderr. Nothing written to stdout or stderr ever holds a secret.
 *
 * In stdio mode stdout carries only MCP messages: `console.log`, `console.info`
 * and `console.debug` go to stderr while the CLI runs.
 */
export async function run(argv: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const redactor = createRedactor(SECRET_VARIABLES.map((name) => io.env[name]));
  const say = (text: string) => {
    io.stderr.write(redactor.text(`${text}\n`));
  };

  let config: ResolvedMynaMcpConfig;
  try {
    config = resolveMynaMcpConfig({ env: io.env, argv });
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    say(`myna-mcp: ${error.message}\n\n${usageText()}\nRun myna-mcp --help for every setting.`);
    return EXIT.usage;
  }
  if (config.command === 'help') {
    io.stdout.write(helpText());
    return EXIT.ok;
  }
  if (config.command === 'version') {
    io.stdout.write(`${PACKAGE_VERSION}\n`);
    return EXIT.ok;
  }
  for (const warning of config.warnings) say(`myna-mcp warn: ${warning}`);

  const restoreConsole =
    config.transport.kind === 'stdio'
      ? redirectConsole((text) => io.stderr.write(redactor.text(text)))
      : undefined;
  try {
    return await serve(config, io, say, redactor);
  } finally {
    restoreConsole?.();
  }
}

async function serve(
  config: ResolvedMynaMcpConfig,
  io: CliIo,
  say: (text: string) => void,
  redactor: Redactor,
): Promise<number> {
  let started: StartedServer;
  try {
    started = await startServer({
      ...config.options,
      log: (line) => io.stderr.write(`${redactor.text(line)}\n`),
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      say(`myna-mcp: ${error.message}`);
      return EXIT.usage;
    }
    say(`myna-mcp: could not start: ${messageOf(error)}`);
    return EXIT.failure;
  }
  const { server, runtime } = started;
  const { log } = runtime.ctx;
  const signals = listenForSignals(io.signals);

  try {
    if (config.transport.kind === 'stdio') {
      log.info(startLine(server.info, 'stdio'));
      const served = serveStdio(runtime, { stdin: io.stdin, stdout: io.stdout }).then(
        () => 'end' as const,
      );
      let reason: 'end' | ShutdownSignal;
      try {
        reason = await Promise.race([served, signals.received]);
      } catch (error) {
        log.error(`stdio failed: ${messageOf(error)}`);
        await closeWithin(started, log);
        return EXIT.failure;
      }
      log.info(reason === 'end' ? 'input ended; shutting down' : `${reason}; shutting down`);
    } else {
      const { host, port, path } = config.transport;
      let url: string;
      try {
        url = (await serveHttp(runtime, { host, port, path })).url;
      } catch (error) {
        say(`myna-mcp: ${messageOf(error)}`);
        await closeWithin(started, log);
        return error instanceof ValidationError ? EXIT.usage : EXIT.failure;
      }
      const auth =
        runtime.ctx.settings.httpToken === undefined ? 'no bearer token' : 'bearer token required';
      log.info(startLine(server.info, url, auth));
      log.info(`${await signals.received}; shutting down`);
    }
    return (await closeWithin(started, log)) ? EXIT.ok : EXIT.failure;
  } finally {
    signals.dispose();
  }
}

/**
 * Close the server within the shutdown budget.
 *
 * @returns False when closing failed or took longer than the budget.
 */
async function closeWithin(
  started: StartedServer,
  log: { error(message: string): void },
): Promise<boolean> {
  const budget = MYNA_MCP_DEFAULTS.shutdownTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const overran = new Promise<'overran'>((resolve) => {
    timer = setTimeout(() => resolve('overran'), budget);
  });
  try {
    const outcome = await Promise.race([
      started.server.close().then(() => 'closed' as const),
      overran,
    ]);
    if (outcome === 'overran') {
      log.error(`shutdown took longer than ${budget} ms`);
      return false;
    }
    return true;
  } catch (error) {
    log.error(`shutdown failed: ${messageOf(error)}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve on the first SIGINT or SIGTERM; `dispose` stops listening. */
function listenForSignals(source: SignalSource): {
  received: Promise<ShutdownSignal>;
  dispose(): void;
} {
  let resolve: (signal: ShutdownSignal) => void = () => {};
  const received = new Promise<ShutdownSignal>((settle) => {
    resolve = settle;
  });
  const listeners = (['SIGINT', 'SIGTERM'] as const).map((signal) => {
    const listener = () => resolve(signal);
    source.on(signal, listener);
    return { signal, listener };
  });
  return {
    received,
    dispose: () => {
      for (const { signal, listener } of listeners) source.off(signal, listener);
    },
  };
}

/** The one line the CLI logs once it serves: what runs, without secrets. */
function startLine(info: MynaServerInfo, where: string, auth?: string): string {
  const mode = info.mode === 'dry_run' ? 'dry-run mode' : 'live mode';
  const allowList = info.allowList.enabled
    ? `allow list of ${info.allowList.size} ${info.allowList.size === 1 ? 'recipient' : 'recipients'}`
    : 'no allow list';
  return [
    `myna-mcp ${info.version} serving ${where} in ${mode}`,
    ...(auth === undefined ? [] : [auth]),
    `phone-number id ${info.phoneNumberId}`,
    `Graph API ${info.graphApiVersion}`,
    allowList,
    `toolsets ${info.toolsets.join(', ')} (${info.tools.length} tools)`,
  ].join('; ');
}

/** The synopsis, built from the settings table so it cannot drift from the flags. */
export function usageText(): string {
  const flagOf = (setting: ConfigSetting) =>
    setting.flag === undefined
      ? undefined
      : `${setting.flag}${setting.value === undefined ? '' : ` ${setting.value}`}`;
  const general = CONFIG_SETTINGS.filter((setting) => !HTTP_KEYS.has(setting.key))
    .sort((a, b) => leading(a) - leading(b))
    .map(flagOf)
    .filter((flag): flag is string => flag !== undefined)
    .map((flag) => `[${flag}]`);
  const http = CONFIG_SETTINGS.filter((setting) => HTTP_KEYS.has(setting.key))
    .map(flagOf)
    .filter((flag): flag is string => flag !== undefined);
  const [httpSwitch, ...httpFlags] = http;
  const words = [...general];
  if (httpSwitch !== undefined) {
    words.push(`[${[httpSwitch, ...httpFlags.map((flag) => `[${flag}]`)].join(' ')}]`);
  }
  return [
    'Usage:',
    wrap(words, '  myna-mcp ', '           '),
    '  myna-mcp --help',
    '  myna-mcp --version',
    '',
  ].join('\n');
}

/** The switches the synopsis shows first, the way they are most often used. */
const LEADING_KEYS: ReadonlyArray<string> = ['dryRun', 'allowedRecipients'];

function leading(setting: ConfigSetting): number {
  const index = LEADING_KEYS.indexOf(setting.key);
  return index === -1 ? LEADING_KEYS.length : index;
}

/** The text `--help` prints: the synopsis, every setting, and the exit codes. */
export function helpText(): string {
  const lines = [
    'myna-mcp: a Model Context Protocol server for one WhatsApp development number.',
    '',
    usageText(),
    'It serves stdio by default, or Streamable HTTP on a loopback address with --http.',
    '',
    'Settings. Each takes its environment variable first, then its flag, then the default.',
    'Secrets come from the environment only and are never printed.',
    '',
  ];
  for (const setting of CONFIG_SETTINGS) {
    const names = [
      setting.env,
      setting.flag === undefined
        ? undefined
        : `${setting.flag}${setting.value === undefined ? '' : ` ${setting.value}`}`,
    ].filter((name): name is string => name !== undefined);
    lines.push(`  ${names.join(', ')}${setting.secret ? ' (secret: environment only)' : ''}`);
    lines.push(
      wrap(
        `${setting.description}. Default: ${setting.defaultText}.`.split(' '),
        '      ',
        '      ',
      ),
    );
  }
  lines.push(
    '  --help, -h',
    '      Print this help.',
    '  --version',
    '      Print the version.',
    '',
    'Exit codes: 0 after a clean shutdown, 1 on a runtime failure, 2 on a usage or',
    'configuration error.',
    '',
  );
  return lines.join('\n');
}

/** `words` joined by spaces, broken into lines of at most {@link WIDTH} characters. */
function wrap(words: ReadonlyArray<string>, first: string, rest: string): string {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of words) {
    if (!empty && line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = rest;
      empty = true;
    }
    line += empty ? word : ` ${word}`;
    empty = false;
  }
  lines.push(line);
  return lines.join('\n');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
