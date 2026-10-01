import { parseArgs } from 'node:util';
import { isWebhookEventName, WEBHOOK_EVENT_NAMES } from '../events/names.js';
import type { WebhookEventName } from '../events/types.js';
import { isLoopbackHostname } from '../simulator/deliver.js';
import { loadRecordedFiles, type RecordedFile, replayDelays, wait } from '../simulator/replay.js';
import { WebhookSimulator } from '../simulator/simulator.js';
import type { BuildInput, DeliveryResult, ReplayOptions } from '../simulator/types.js';

/** What the CLI reads and writes, passed in so it can be tested without a process. */
export interface CliIo {
  /** Environment variables; `MYNA_APP_SECRET` is read from here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where results go. */
  readonly stdout: { write(text: string): unknown };
  /** Where usage and errors go. */
  readonly stderr: { write(text: string): unknown };
}

const USAGE = `Usage:
  myna-webhooks send <event-name> --url <url> [options]
  myna-webhooks replay <file-or-dir>... --url <url> [options]
  myna-webhooks events
  myna-webhooks --help

Sign WhatsApp webhook payloads and POST them to a local endpoint.

Commands:
  send <event-name>         Build one event with realistic defaults and deliver it
  replay <file-or-dir>...   Deliver recorded webhooks (.json files, directories in
                            file name order), re-signed with the app secret
  events                    List the event names send accepts

Options:
  --url <url>               Where to POST; a loopback host unless --allow-remote
  --app-secret <secret>     The app secret to sign with. Prefer MYNA_APP_SECRET,
                            which keeps the secret out of shell history
  --allow-remote            Allow a --url whose host is not loopback
  -h, --help                Show this help

Options of send:
  --input <json>            The event's builder input, as a JSON object
  --from <digits>           The sender of a message, or the recipient of a status
  --message-id <id>         The id of a message, or of the message a status is about
  --text <body>             The text of a message.text

Options of replay:
  --timing none|recorded    Back to back (default), or with the recorded gaps
  --speed <n>               Divide recorded gaps by n (default 1)
  --max-delay <ms>          Longest wait between two deliveries (default 5000)

Exit status: 0 when every delivery got a 2xx answer, 1 on any other answer or a
network error, 2 on a usage error.
`;

const OPTIONS = {
  url: { type: 'string' },
  'app-secret': { type: 'string' },
  'allow-remote': { type: 'boolean' },
  input: { type: 'string' },
  from: { type: 'string' },
  text: { type: 'string' },
  'message-id': { type: 'string' },
  timing: { type: 'string' },
  speed: { type: 'string' },
  'max-delay': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];
type Option = keyof typeof OPTIONS;

/** The options each command takes, besides `--help`. */
const COMMAND_OPTIONS: Readonly<Record<string, ReadonlyArray<Option>>> = {
  send: ['url', 'app-secret', 'allow-remote', 'input', 'from', 'text', 'message-id'],
  replay: ['url', 'app-secret', 'allow-remote', 'timing', 'speed', 'max-delay'],
  events: [],
};

/** A mistake in the command line: reported with the usage, exit status 2. */
class UsageError extends Error {}

/** Where the CLI writes: an output stream with every known secret masked. */
type Writer = { write(text: string): unknown };

/**
 * Run `myna-webhooks` with the arguments after the program name. Resolves the
 * exit code: 0 when every delivery got a 2xx answer, 1 on any other answer or a
 * network error, 2 on a usage error. Usage and errors go to `stderr`, results to
 * `stdout`; the app secret is never written to either.
 */
export async function run(argv: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const secrets = secretsIn(argv, io.env);
  const stdout = masked(io.stdout, secrets);
  const stderr = masked(io.stderr, secrets);
  try {
    return await command(argv, io.env, stdout);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`myna-webhooks: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    stderr.write(`myna-webhooks: ${describe(error)}\n`);
    return 1;
  }
}

async function command(
  argv: ReadonlyArray<string>,
  env: CliIo['env'],
  stdout: Writer,
): Promise<number> {
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(describe(error));
  }
  const { values, positionals } = parsed;
  const [name, ...operands] = positionals;
  if (values.help === true || name === 'help') {
    stdout.write(USAGE);
    return 0;
  }
  if (name === undefined) throw new UsageError('a command is required');
  const allowed = COMMAND_OPTIONS[name];
  if (allowed === undefined) throw new UsageError(`unknown command: ${name}`);
  for (const option of Object.keys(values) as Option[]) {
    if (option !== 'help' && !allowed.includes(option)) {
      throw new UsageError(`--${option} does not apply to ${name}`);
    }
  }

  switch (name) {
    case 'send':
      return send(operands, values, env, stdout);
    case 'replay':
      return replay(operands, values, env, stdout);
    default:
      if (operands.length > 0) throw new UsageError('events takes no arguments');
      stdout.write(`${WEBHOOK_EVENT_NAMES.join('\n')}\n`);
      return 0;
  }
}

/** `send <event-name>`: build one event and deliver it. */
async function send(
  operands: ReadonlyArray<string>,
  values: Values,
  env: CliIo['env'],
  stdout: Writer,
): Promise<number> {
  const [name, ...rest] = operands;
  if (name === undefined || rest.length > 0) throw new UsageError('send takes one event name');
  if (!isWebhookEventName(name)) {
    throw new UsageError(`unknown event name: ${name} (myna-webhooks events lists them)`);
  }
  const url = deliveryUrl(values);
  const simulator = new WebhookSimulator({
    appSecret: appSecret(values, env),
    allowRemote: values['allow-remote'] === true,
  });
  const input = { ...parseInput(values.input), ...shorthands(name, values) };
  let payload: ReturnType<WebhookSimulator['build']>;
  try {
    payload = simulator.build(name, input as BuildInput[typeof name]);
  } catch (error) {
    throw new UsageError(`--input: ${describe(error)}`);
  }
  const result = await simulator.deliver(url, payload);
  stdout.write(resultLine(name, result));
  return isSuccess(result) ? 0 : 1;
}

/** `replay <file-or-dir>...`: deliver recorded webhooks, re-signed. */
async function replay(
  operands: ReadonlyArray<string>,
  values: Values,
  env: CliIo['env'],
  stdout: Writer,
): Promise<number> {
  if (operands.length === 0) throw new UsageError('replay takes at least one file or directory');
  const url = deliveryUrl(values);
  const simulator = new WebhookSimulator({
    appSecret: appSecret(values, env),
    allowRemote: values['allow-remote'] === true,
  });
  const options = replayOptions(values);
  const files: RecordedFile[] = [];
  for (const path of operands) {
    try {
      files.push(...(await loadRecordedFiles(path)));
    } catch (error) {
      throw new UsageError(describe(error));
    }
  }
  if (files.length === 0) throw new UsageError('no recorded webhooks (.json files) found');
  const delays = replayDelays(
    files.map(({ recording }) => recording),
    options,
  );

  let failures = 0;
  for (const [index, { file, recording }] of files.entries()) {
    await wait(delays[index] ?? 0);
    const [result] = await simulator.replay(url, [recording]);
    if (result === undefined) continue;
    stdout.write(resultLine(file, result));
    if (!isSuccess(result)) failures += 1;
  }
  return failures === 0 ? 0 : 1;
}

/** The `--url`, which must be http or https, on a loopback host unless `--allow-remote`. */
function deliveryUrl(values: Values): URL {
  if (values.url === undefined) throw new UsageError('--url is required');
  let url: URL;
  try {
    url = new URL(values.url);
  } catch {
    throw new UsageError('--url must be an absolute http or https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError('--url must be an absolute http or https URL');
  }
  if (values['allow-remote'] !== true && !isLoopbackHostname(url.hostname)) {
    throw new UsageError(
      `--url host ${url.hostname} is not loopback (localhost, 127.0.0.0/8 or ::1); pass --allow-remote to deliver there`,
    );
  }
  return url;
}

/** The secret from `--app-secret`, or else from `MYNA_APP_SECRET`. */
function appSecret(values: Values, env: CliIo['env']): string {
  const secret = values['app-secret'] ?? env.MYNA_APP_SECRET;
  if (secret === undefined || secret === '') {
    throw new UsageError('an app secret is required: set MYNA_APP_SECRET or pass --app-secret');
  }
  return secret;
}

/** `--input`, which must be a JSON object. */
function parseInput(text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UsageError('--input must be a JSON object');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UsageError('--input must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/** The builder fields `--from`, `--message-id` and `--text` set for `name`. */
function shorthands(name: WebhookEventName, values: Values): Record<string, string> {
  const message = name.startsWith('message.');
  const status = name.startsWith('status.');
  const fields: Record<string, string> = {};
  if (values.from !== undefined) {
    if (!message && !status) throw new UsageError('--from applies to message and status events');
    if (!/^\d+$/.test(values.from)) throw new UsageError('--from must be digits, without +');
    fields[message ? 'from' : 'recipientId'] = values.from;
  }
  if (values['message-id'] !== undefined) {
    if (!message && !status) {
      throw new UsageError('--message-id applies to message and status events');
    }
    fields[message ? 'id' : 'messageId'] = values['message-id'];
  }
  if (values.text !== undefined) {
    if (name !== 'message.text') throw new UsageError('--text applies to message.text');
    fields.body = values.text;
  }
  return fields;
}

/** `--timing`, `--speed` and `--max-delay` as replay options. */
function replayOptions(values: Values): ReplayOptions {
  const { timing } = values;
  if (timing !== undefined && timing !== 'none' && timing !== 'recorded') {
    throw new UsageError('--timing must be none or recorded');
  }
  const speed = values.speed === undefined ? undefined : Number(values.speed);
  if (speed !== undefined && !(Number.isFinite(speed) && speed > 0)) {
    throw new UsageError('--speed must be a positive number');
  }
  const maxDelay = values['max-delay'] === undefined ? undefined : Number(values['max-delay']);
  if (maxDelay !== undefined && !(Number.isFinite(maxDelay) && maxDelay >= 0)) {
    throw new UsageError('--max-delay must be a number of milliseconds, 0 or more');
  }
  return {
    ...(timing === undefined ? {} : { timing }),
    ...(speed === undefined ? {} : { speed }),
    ...(maxDelay === undefined ? {} : { maxDelayMs: maxDelay }),
  };
}

function isSuccess(result: DeliveryResult): boolean {
  return result.status >= 200 && result.status < 300;
}

/** One output line: what was delivered and the answer, with the start of a failure's body. */
function resultLine(label: string, result: DeliveryResult): string {
  const body = result.body.replace(/\s+/g, ' ').trim();
  const detail = isSuccess(result) || body === '' ? '' : ` ${body.slice(0, 200)}`;
  return `${label}: ${result.status}${detail}\n`;
}

/** An error's message, with the system error code behind a failed fetch when there is one. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { code?: unknown } | undefined;
  return typeof cause?.code === 'string' ? `${error.message} (${cause.code})` : error.message;
}

/** Every secret the command line or the environment holds, for masking. */
function secretsIn(argv: ReadonlyArray<string>, env: CliIo['env']): string[] {
  const secrets = new Set<string>();
  if (env.MYNA_APP_SECRET) secrets.add(env.MYNA_APP_SECRET);
  for (const [index, arg] of argv.entries()) {
    // A value after the flag that starts with a dash is refused by the parser,
    // whose messages never repeat values, so it needs no masking.
    const next = argv[index + 1];
    if (arg === '--app-secret' && next !== undefined && next !== '' && !next.startsWith('-')) {
      secrets.add(next);
    }
    if (arg.startsWith('--app-secret=') && arg.length > '--app-secret='.length) {
      secrets.add(arg.slice('--app-secret='.length));
    }
  }
  return [...secrets];
}

/** `stream`, with every occurrence of a secret replaced before it is written. */
function masked(stream: Writer, secrets: ReadonlyArray<string>): Writer {
  return {
    write: (text: string) =>
      stream.write(secrets.reduce((out, secret) => out.split(secret).join('***'), text)),
  };
}
