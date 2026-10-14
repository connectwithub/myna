import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_GRAPH_API_VERSION,
  ValidationError,
  type ValidationIssue,
} from '@mynakit/cloud-api';
import { MYNA_MCP_DEFAULTS } from './defaults.js';
import { isToolset, TOOLSET_NAMES, type Toolset } from './names.js';
import { type AllowList, parseAllowList, splitList } from './safety/allow-list.js';
import { isLoopbackBindHost, isLoopbackUrl } from './safety/loopback.js';

/** `live` reaches Meta; `dry_run` reaches an in-process fake Graph API. */
export type MynaMcpMode = 'live' | 'dry_run';

/** Where a resolved setting came from. */
export type ConfigSource = 'env' | 'flag' | 'default';

/** How the CLI serves: stdio (the default), or Streamable HTTP on a loopback address. */
export type TransportChoice =
  | {
      /** Serve over the process's stdin and stdout. */
      readonly kind: 'stdio';
    }
  | {
      /** Serve Streamable HTTP. */
      readonly kind: 'http';
      /** The loopback address to bind. */
      readonly host: '127.0.0.1' | '::1' | 'localhost';
      /** The port; 0 picks a free one. */
      readonly port: number;
      /** The path the endpoint answers on, e.g. `/mcp`. */
      readonly path: string;
    };

/**
 * Options of `createMynaMcpServer`. The server never reads the environment
 * itself; the CLI builds these with {@link resolveMynaMcpConfig}.
 */
export interface MynaMcpServerOptions {
  /** The access token of the development number. Required in live mode; a system-user token is recommended. */
  accessToken?: string | undefined;
  /** The phone-number id to send from. Required in live mode. */
  phoneNumberId?: string | undefined;
  /** The WhatsApp Business Account id. The template tools and `myna://templates` need it. */
  businessAccountId?: string | undefined;
  /** Graph API version, `v` followed by `major.minor`. Default: cloud-api's `DEFAULT_GRAPH_API_VERSION`. */
  graphApiVersion?: string | undefined;
  /** Start an in-process fake Graph API and send everything there. Default false. */
  dryRun?: boolean | undefined;
  /**
   * The only recipients the send tools may message: phone numbers in
   * international format, where spaces, `-`, `(`, `)` and a leading `+` are
   * ignored, and business-scoped user ids such as `US.abc123`, kept whole with
   * their country code in capitals. Unset allows every recipient; an empty list
   * is an error.
   */
  allowedRecipients?: ReadonlyArray<string> | undefined;
  /** The app secret simulated webhooks are signed with: the one the local endpoint verifies with. */
  appSecret?: string | undefined;
  /** The local webhook endpoint the `simulate_*` tools deliver to by default. Loopback only. */
  webhookUrl?: string | undefined;
  /** The directory every file path must stay inside. Default: the working directory at start. */
  root?: string | undefined;
  /** The toolsets to serve. Default: all. `doctor` is always served. */
  toolsets?: ReadonlyArray<Toolset> | undefined;
  /** How long one tool call may run, in milliseconds: 1 000 to 300 000. Default 45 000. */
  toolTimeoutMs?: number | undefined;
  /** Sends allowed in any 60 s window: 1 to 600. Default 30. */
  maxSendsPerMinute?: number | undefined;
  /** The bearer token HTTP clients must send. Required for HTTP in live mode; at least 32 characters. */
  httpToken?: string | undefined;
  /** Graph calls in flight at once. Default 4. */
  maxConcurrentCalls?: number | undefined;
  /** Largest inline upload or download, in bytes. Default 2 MiB. */
  maxInlineBytes?: number | undefined;
  /** Where log lines go, one call per line, secrets redacted. Default: stderr. */
  log?: ((line: string) => void) | undefined;
  /** The Graph API's base URL, for tests and proxies. Default: Meta's. */
  baseUrl?: string | undefined;
  /** The `fetch` the Graph client uses. Default: the global one. */
  fetch?: typeof fetch | undefined;
}

/** What {@link resolveMynaMcpConfig} reads. */
export interface ResolveConfigInput {
  /** The environment, e.g. `process.env`. Secrets are read only from here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Command-line arguments, without the node binary and script. */
  readonly argv?: ReadonlyArray<string> | undefined;
}

/** The CLI's configuration, resolved from the environment, the flags and the defaults. */
export interface ResolvedMynaMcpConfig {
  /** `help` and `version` print and exit; `serve` starts the server. */
  readonly command: 'serve' | 'help' | 'version';
  /** The options to pass to `createMynaMcpServer`. Never `baseUrl` or `fetch`. */
  readonly options: MynaMcpServerOptions;
  /** How to serve. */
  readonly transport: TransportChoice;
  /** Where each setting came from, by option name (and `transport`, `httpHost`, `httpPort`, `httpPath`). */
  readonly sources: Readonly<Record<string, ConfigSource>>;
  /** Things worth telling the user that do not stop the server, e.g. an unknown `MYNA_MCP_*` variable. */
  readonly warnings: ReadonlyArray<string>;
}

/** One row of the configuration table, as `--help` lists it. */
export interface ConfigSetting {
  /** The option, or `transport`, `httpHost`, `httpPort` or `httpPath`. */
  readonly key: string;
  /** The environment variable, when the setting has one. */
  readonly env?: string;
  /** The flag, when the setting has one. */
  readonly flag?: string;
  /** The flag's value placeholder, e.g. `<list>`; absent for a switch. */
  readonly value?: string;
  /** A secret: read from the environment only, never printed. */
  readonly secret: boolean;
  /** The default, in words. */
  readonly defaultText: string;
  /** What it does. */
  readonly description: string;
}

/** Every setting, in the order `--help` lists them. */
export const CONFIG_SETTINGS: ReadonlyArray<ConfigSetting> = Object.freeze([
  {
    key: 'accessToken',
    env: 'WHATSAPP_TOKEN',
    secret: true,
    defaultText: 'required in live mode',
    description: 'Access token of the development number; a system-user token is recommended',
  },
  {
    key: 'phoneNumberId',
    env: 'WHATSAPP_PHONE_NUMBER_ID',
    flag: '--phone-number-id',
    value: '<id>',
    secret: false,
    defaultText: 'required in live mode',
    description: 'The phone-number id to send from (digits)',
  },
  {
    key: 'businessAccountId',
    env: 'WHATSAPP_BUSINESS_ACCOUNT_ID',
    flag: '--business-account-id',
    value: '<id>',
    secret: false,
    defaultText: 'unset',
    description: 'The WhatsApp Business Account id; the template tools need it',
  },
  {
    key: 'graphApiVersion',
    env: 'MYNA_MCP_GRAPH_API_VERSION',
    flag: '--graph-api-version',
    value: '<v>',
    secret: false,
    defaultText: DEFAULT_GRAPH_API_VERSION,
    description: 'Graph API version, v<major>.<minor>',
  },
  {
    key: 'dryRun',
    env: 'MYNA_MCP_DRY_RUN',
    flag: '--dry-run',
    secret: false,
    defaultText: 'off',
    description: 'Use an in-process fake Graph API; 1 or true turns it on, from either source',
  },
  {
    key: 'allowedRecipients',
    env: 'MYNA_MCP_ALLOWED_RECIPIENTS',
    flag: '--allowed-recipients',
    value: '<list>',
    secret: false,
    defaultText: 'unset: every recipient',
    description:
      'Comma-separated recipients (phone numbers or business-scoped user ids) the send tools may message',
  },
  {
    key: 'appSecret',
    env: 'MYNA_APP_SECRET',
    secret: true,
    defaultText: 'unset',
    description: 'App secret simulated webhooks are signed with; must match the local endpoint',
  },
  {
    key: 'webhookUrl',
    env: 'MYNA_MCP_WEBHOOK_URL',
    flag: '--webhook-url',
    value: '<url>',
    secret: false,
    defaultText: 'unset',
    description: 'Loopback URL of the local webhook endpoint the simulate_* tools deliver to',
  },
  {
    key: 'root',
    env: 'MYNA_MCP_ROOT',
    flag: '--root',
    value: '<dir>',
    secret: false,
    defaultText: 'the working directory',
    description: 'Directory every file path must stay inside',
  },
  {
    key: 'toolsets',
    env: 'MYNA_MCP_TOOLSETS',
    flag: '--toolsets',
    value: '<list>',
    secret: false,
    defaultText: 'all',
    description: `Comma-separated: ${TOOLSET_NAMES.join(', ')}; doctor is always on`,
  },
  {
    key: 'toolTimeoutMs',
    env: 'MYNA_MCP_TOOL_TIMEOUT_MS',
    flag: '--tool-timeout-ms',
    value: '<ms>',
    secret: false,
    defaultText: String(MYNA_MCP_DEFAULTS.toolTimeoutMs),
    description: 'How long one tool call may run: 1000 to 300000',
  },
  {
    key: 'maxSendsPerMinute',
    env: 'MYNA_MCP_MAX_SENDS_PER_MINUTE',
    flag: '--max-sends-per-minute',
    value: '<n>',
    secret: false,
    defaultText: String(MYNA_MCP_DEFAULTS.maxSendsPerMinute),
    description: 'Sends allowed in any 60 s window: 1 to 600',
  },
  {
    key: 'httpToken',
    env: 'MYNA_MCP_HTTP_TOKEN',
    secret: true,
    defaultText: 'unset',
    description: 'Bearer token for HTTP mode; required in live mode, at least 32 characters',
  },
  {
    key: 'transport',
    flag: '--http',
    secret: false,
    defaultText: 'stdio',
    description: 'Serve Streamable HTTP on a loopback address instead of stdio',
  },
  {
    key: 'httpHost',
    flag: '--host',
    value: '<loopback>',
    secret: false,
    defaultText: MYNA_MCP_DEFAULTS.httpHost,
    description: 'HTTP address: 127.0.0.1, ::1 or localhost',
  },
  {
    key: 'httpPort',
    flag: '--port',
    value: '<n>',
    secret: false,
    defaultText: String(MYNA_MCP_DEFAULTS.httpPort),
    description: 'HTTP port; 0 picks a free one',
  },
  {
    key: 'httpPath',
    flag: '--path',
    value: '<p>',
    secret: false,
    defaultText: MYNA_MCP_DEFAULTS.httpPath,
    description: 'HTTP path',
  },
] satisfies ConfigSetting[]);

/** The variables that hold secrets: never accepted as flags, never printed. */
export const SECRET_VARIABLES = Object.freeze([
  'WHATSAPP_TOKEN',
  'MYNA_APP_SECRET',
  'MYNA_MCP_HTTP_TOKEN',
] as const);

/** A flag named like a secret; the CLI refuses it whatever its value. */
const SECRET_FLAG = /(?:^|-)(?:token|secret|password)$/i;

const FLAG_OPTIONS = {
  'dry-run': { type: 'boolean' },
  'allowed-recipients': { type: 'string' },
  'phone-number-id': { type: 'string' },
  'business-account-id': { type: 'string' },
  'graph-api-version': { type: 'string' },
  'webhook-url': { type: 'string' },
  root: { type: 'string' },
  toolsets: { type: 'string' },
  'tool-timeout-ms': { type: 'string' },
  'max-sends-per-minute': { type: 'string' },
  http: { type: 'boolean' },
  host: { type: 'string' },
  port: { type: 'string' },
  path: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} as const;

type FlagName = keyof typeof FLAG_OPTIONS;
type FlagValues = {
  [K in FlagName]?: (typeof FLAG_OPTIONS)[K]['type'] extends 'boolean' ? boolean : string;
};

const KNOWN_VARIABLES: ReadonlySet<string> = new Set(
  CONFIG_SETTINGS.flatMap((setting) => (setting.env === undefined ? [] : [setting.env])),
);

const OPTION_KEYS: ReadonlySet<string> = new Set([
  'accessToken',
  'phoneNumberId',
  'businessAccountId',
  'graphApiVersion',
  'dryRun',
  'allowedRecipients',
  'appSecret',
  'webhookUrl',
  'root',
  'toolsets',
  'toolTimeoutMs',
  'maxSendsPerMinute',
  'httpToken',
  'maxConcurrentCalls',
  'maxInlineBytes',
  'log',
  'baseUrl',
  'fetch',
] satisfies Array<keyof MynaMcpServerOptions>);

/** The integer settings and their bounds. */
const INTEGER_RANGES = {
  toolTimeoutMs: { min: 1_000, max: 300_000 },
  maxSendsPerMinute: { min: 1, max: 600 },
  maxConcurrentCalls: { min: 1, max: 64 },
  maxInlineBytes: { min: 1, max: 104_857_600 },
} as const;

/**
 * Resolve the CLI's configuration from the environment and the flags.
 *
 * - Each setting takes the environment first, then the flag, then the default.
 * - The dry run is on when either the environment or the flag turns it on:
 *   precedence never turns a safety setting off.
 * - Secrets (`WHATSAPP_TOKEN`, `MYNA_APP_SECRET`, `MYNA_MCP_HTTP_TOKEN`) come from
 *   the environment only, because other local users can read a process's
 *   arguments. A flag named like a secret is refused, and its value is never repeated.
 * - No variable or flag sets the Graph base URL or `fetch`, so nothing can point
 *   the token at another host.
 *
 * @throws {ValidationError} for an unknown or malformed flag, and for any
 * invalid setting, with the path of each problem. No message holds a secret.
 */
export function resolveMynaMcpConfig(input: ResolveConfigInput): ResolvedMynaMcpConfig {
  const argv = [...(input.argv ?? [])];
  const flags = parseFlags(argv);
  const stdio: TransportChoice = { kind: 'stdio' };
  if (flags.help === true) {
    return { command: 'help', options: {}, transport: stdio, sources: {}, warnings: [] };
  }
  if (flags.version === true) {
    return { command: 'version', options: {}, transport: stdio, sources: {}, warnings: [] };
  }

  const env = input.env;
  const sources: Record<string, ConfigSource> = {};
  const warnings: string[] = [];
  const issues: ValidationIssue[] = [];
  const options: MynaMcpServerOptions = {};

  for (const name of Object.keys(env).sort()) {
    if (name.startsWith('MYNA_MCP_') && !KNOWN_VARIABLES.has(name)) {
      warnings.push(`${name} is not a myna-mcp setting and is ignored; check its spelling.`);
    }
  }

  const pick = (key: string, variable: string | undefined, flag: FlagName | undefined) => {
    const fromEnv = variable === undefined ? undefined : nonEmpty(env[variable]);
    const flagValue = flag === undefined ? undefined : flags[flag];
    const fromFlag = typeof flagValue === 'string' ? flagValue : undefined;
    if (fromEnv !== undefined) {
      sources[key] = 'env';
      if (fromFlag !== undefined && fromFlag !== fromEnv) {
        warnings.push(`--${String(flag)} is ignored because ${variable} is set.`);
      }
      return fromEnv;
    }
    if (fromFlag !== undefined) {
      sources[key] = 'flag';
      return fromFlag;
    }
    sources[key] = 'default';
    return undefined;
  };

  const accessToken = pick('accessToken', 'WHATSAPP_TOKEN', undefined);
  if (accessToken !== undefined) options.accessToken = accessToken;
  const phoneNumberId = pick('phoneNumberId', 'WHATSAPP_PHONE_NUMBER_ID', 'phone-number-id');
  if (phoneNumberId !== undefined) options.phoneNumberId = phoneNumberId;
  const businessAccountId = pick(
    'businessAccountId',
    'WHATSAPP_BUSINESS_ACCOUNT_ID',
    'business-account-id',
  );
  if (businessAccountId !== undefined) options.businessAccountId = businessAccountId;
  const graphApiVersion = pick(
    'graphApiVersion',
    'MYNA_MCP_GRAPH_API_VERSION',
    'graph-api-version',
  );
  if (graphApiVersion !== undefined) options.graphApiVersion = graphApiVersion;

  const dryRunEnv = parseSwitch(env.MYNA_MCP_DRY_RUN, issues);
  const dryRunFlag = flags['dry-run'] === true;
  options.dryRun = dryRunEnv === true || dryRunFlag;
  sources.dryRun =
    dryRunEnv === true
      ? 'env'
      : dryRunFlag
        ? 'flag'
        : nonEmpty(env.MYNA_MCP_DRY_RUN) !== undefined
          ? 'env'
          : 'default';

  // An allow list that is set but empty must fail closed, so an empty value counts as set.
  const allowListEnv = env.MYNA_MCP_ALLOWED_RECIPIENTS;
  const allowListFlag = flags['allowed-recipients'];
  if (allowListEnv !== undefined) {
    sources.allowedRecipients = 'env';
    options.allowedRecipients = splitList(allowListEnv);
    if (typeof allowListFlag === 'string') {
      warnings.push('--allowed-recipients is ignored because MYNA_MCP_ALLOWED_RECIPIENTS is set.');
    }
  } else if (typeof allowListFlag === 'string') {
    sources.allowedRecipients = 'flag';
    options.allowedRecipients = splitList(allowListFlag);
  } else {
    sources.allowedRecipients = 'default';
  }

  const appSecret = pick('appSecret', 'MYNA_APP_SECRET', undefined);
  if (appSecret !== undefined) options.appSecret = appSecret;
  const webhookUrl = pick('webhookUrl', 'MYNA_MCP_WEBHOOK_URL', 'webhook-url');
  if (webhookUrl !== undefined) options.webhookUrl = webhookUrl;
  const root = pick('root', 'MYNA_MCP_ROOT', 'root');
  if (root !== undefined) options.root = root;
  const toolsets = pick('toolsets', 'MYNA_MCP_TOOLSETS', 'toolsets');
  if (toolsets !== undefined) options.toolsets = splitList(toolsets) as Toolset[];
  const toolTimeoutMs = pick('toolTimeoutMs', 'MYNA_MCP_TOOL_TIMEOUT_MS', 'tool-timeout-ms');
  if (toolTimeoutMs !== undefined) {
    options.toolTimeoutMs = parseInteger(toolTimeoutMs, 'toolTimeoutMs', issues);
  }
  const maxSends = pick(
    'maxSendsPerMinute',
    'MYNA_MCP_MAX_SENDS_PER_MINUTE',
    'max-sends-per-minute',
  );
  if (maxSends !== undefined) {
    options.maxSendsPerMinute = parseInteger(maxSends, 'maxSendsPerMinute', issues);
  }
  const httpToken = pick('httpToken', 'MYNA_MCP_HTTP_TOKEN', undefined);
  if (httpToken !== undefined) options.httpToken = httpToken;

  const transport = resolveTransport(flags, sources, issues);

  issues.push(...checkServerOptions(options).issues);
  if (transport.kind === 'http' && options.dryRun !== true && options.httpToken === undefined) {
    issues.push({
      path: ['httpToken'],
      message: `HTTP in live mode needs a bearer token: set MYNA_MCP_HTTP_TOKEN (at least ${MYNA_MCP_DEFAULTS.httpTokenMinLength} characters)`,
    });
  }
  if (issues.length > 0) throw configurationError(issues);

  return { command: 'serve', options, transport, sources, warnings };
}

/** The server's settings once checked, with every default applied. */
export interface ServerSettings {
  readonly mode: MynaMcpMode;
  readonly accessToken: string | undefined;
  readonly phoneNumberId: string | undefined;
  readonly businessAccountId: string | undefined;
  readonly graphApiVersion: string;
  readonly allowList: AllowList | undefined;
  readonly appSecret: string | undefined;
  readonly webhookUrl: string | undefined;
  /** Absolute, not yet resolved through symbolic links. */
  readonly root: string;
  readonly toolsets: ReadonlyArray<Toolset>;
  readonly toolTimeoutMs: number;
  readonly maxSendsPerMinute: number;
  readonly maxConcurrentCalls: number;
  readonly maxInlineBytes: number;
  readonly httpToken: string | undefined;
  readonly log: (line: string) => void;
  readonly baseUrl: string | undefined;
  readonly fetch: typeof fetch | undefined;
}

/**
 * Check embedding options and apply the defaults.
 *
 * @param cwd The directory a relative or missing `root` is resolved against.
 * @throws {ValidationError} with every problem and its path; no message holds a secret.
 */
export function resolveServerSettings(options: MynaMcpServerOptions, cwd: string): ServerSettings {
  const { issues, allowList } = checkServerOptions(options);
  if (issues.length > 0) throw configurationError(issues);
  const toolsets = options.toolsets === undefined ? TOOLSET_NAMES : [...new Set(options.toolsets)];
  return Object.freeze({
    mode: options.dryRun === true ? 'dry_run' : 'live',
    accessToken: options.accessToken,
    phoneNumberId: options.phoneNumberId,
    businessAccountId: options.businessAccountId,
    graphApiVersion: options.graphApiVersion ?? DEFAULT_GRAPH_API_VERSION,
    allowList,
    appSecret: options.appSecret,
    webhookUrl: options.webhookUrl,
    root: resolve(cwd, options.root ?? '.'),
    toolsets: Object.freeze(TOOLSET_NAMES.filter((name) => toolsets.includes(name))),
    toolTimeoutMs: options.toolTimeoutMs ?? MYNA_MCP_DEFAULTS.toolTimeoutMs,
    maxSendsPerMinute: options.maxSendsPerMinute ?? MYNA_MCP_DEFAULTS.maxSendsPerMinute,
    maxConcurrentCalls: options.maxConcurrentCalls ?? MYNA_MCP_DEFAULTS.maxConcurrentCalls,
    maxInlineBytes: options.maxInlineBytes ?? MYNA_MCP_DEFAULTS.maxInlineBytes,
    httpToken: options.httpToken,
    log: options.log ?? writeToStderr,
    baseUrl: options.baseUrl,
    fetch: options.fetch,
  } satisfies ServerSettings);
}

/** Every problem with `options`, and the allow list when it is valid. */
function checkServerOptions(options: MynaMcpServerOptions): {
  issues: ValidationIssue[];
  allowList: AllowList | undefined;
} {
  const issues: ValidationIssue[] = [];
  if (typeof options !== 'object' || options === null) {
    return { issues: [{ path: [], message: 'options must be an object' }], allowList: undefined };
  }
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.has(key)) issues.push({ path: [key], message: `${key} is not an option` });
  }

  const optionalString = (key: keyof MynaMcpServerOptions, variable?: string) => {
    const value = options[key];
    if (value !== undefined && typeof value !== 'string') {
      issues.push({
        path: [key],
        message: `${key} must be a string${variable === undefined ? '' : ` (${variable})`}`,
      });
      return false;
    }
    return value !== undefined;
  };

  if (options.dryRun !== undefined && typeof options.dryRun !== 'boolean') {
    issues.push({ path: ['dryRun'], message: 'dryRun must be true or false' });
  }
  const live = options.dryRun !== true;

  const hasToken = optionalString('accessToken', 'WHATSAPP_TOKEN');
  if (live && (!hasToken || options.accessToken === '')) {
    issues.push({
      path: ['accessToken'],
      message: 'live mode needs an access token: set WHATSAPP_TOKEN, or start a dry run',
    });
  }
  const hasPhone = optionalString('phoneNumberId', 'WHATSAPP_PHONE_NUMBER_ID');
  if (live && (!hasPhone || options.phoneNumberId === '')) {
    issues.push({
      path: ['phoneNumberId'],
      message:
        'live mode needs the phone-number id: set WHATSAPP_PHONE_NUMBER_ID or --phone-number-id, or start a dry run',
    });
  }
  optionalString('businessAccountId', 'WHATSAPP_BUSINESS_ACCOUNT_ID');

  if (optionalString('graphApiVersion', 'MYNA_MCP_GRAPH_API_VERSION')) {
    if (!/^v\d+\.\d+$/.test(options.graphApiVersion ?? '')) {
      issues.push({
        path: ['graphApiVersion'],
        message:
          'graphApiVersion must be v followed by major.minor, e.g. v25.0 (MYNA_MCP_GRAPH_API_VERSION, --graph-api-version)',
      });
    }
  }

  let allowList: AllowList | undefined;
  if (options.allowedRecipients !== undefined) {
    if (!Array.isArray(options.allowedRecipients)) {
      issues.push({
        path: ['allowedRecipients'],
        message:
          'allowedRecipients must be a list of phone numbers and business-scoped user ids (MYNA_MCP_ALLOWED_RECIPIENTS)',
      });
    } else {
      const parsed = parseAllowList(options.allowedRecipients);
      issues.push(...parsed.issues);
      allowList = parsed.allowList;
    }
  }

  optionalString('appSecret', 'MYNA_APP_SECRET');
  if (optionalString('webhookUrl', 'MYNA_MCP_WEBHOOK_URL')) {
    if (!isLoopbackUrl(options.webhookUrl ?? '')) {
      issues.push({
        path: ['webhookUrl'],
        message:
          'webhookUrl must be an http or https URL on this machine: localhost, 127.0.0.0/8 or [::1] (MYNA_MCP_WEBHOOK_URL, --webhook-url)',
      });
    }
  }
  if (optionalString('root', 'MYNA_MCP_ROOT') && options.root === '') {
    issues.push({ path: ['root'], message: 'root must not be empty (MYNA_MCP_ROOT, --root)' });
  }

  if (options.toolsets !== undefined) {
    if (!Array.isArray(options.toolsets)) {
      issues.push({ path: ['toolsets'], message: 'toolsets must be a list of toolset names' });
    } else {
      options.toolsets.forEach((name, index) => {
        if (typeof name !== 'string' || !isToolset(name)) {
          issues.push({
            path: ['toolsets', index],
            message: `toolset ${index} is not one of ${TOOLSET_NAMES.join(', ')} (MYNA_MCP_TOOLSETS, --toolsets)`,
          });
        }
      });
    }
  }

  for (const [key, range] of Object.entries(INTEGER_RANGES)) {
    const value = options[key as keyof typeof INTEGER_RANGES];
    if (value === undefined || Number.isNaN(value)) continue;
    if (!Number.isInteger(value) || value < range.min || value > range.max) {
      issues.push({
        path: [key],
        message: `${key} must be an integer from ${range.min} to ${range.max}`,
      });
    }
  }

  if (optionalString('httpToken', 'MYNA_MCP_HTTP_TOKEN')) {
    if ((options.httpToken ?? '').length < MYNA_MCP_DEFAULTS.httpTokenMinLength) {
      issues.push({
        path: ['httpToken'],
        message: `MYNA_MCP_HTTP_TOKEN must be at least ${MYNA_MCP_DEFAULTS.httpTokenMinLength} characters`,
      });
    }
  }

  if (options.log !== undefined && typeof options.log !== 'function') {
    issues.push({ path: ['log'], message: 'log must be a function that takes one line' });
  }
  if (optionalString('baseUrl')) {
    if (!/^https?:\/\//.test(options.baseUrl ?? '') || !URL.canParse(options.baseUrl ?? '')) {
      issues.push({ path: ['baseUrl'], message: 'baseUrl must be an http or https URL' });
    }
  }
  if (options.fetch !== undefined && typeof options.fetch !== 'function') {
    issues.push({ path: ['fetch'], message: 'fetch must be a function' });
  }
  return { issues, allowList };
}

function parseFlags(argv: ReadonlyArray<string>): FlagValues {
  argv.forEach((token, index) => {
    const name = flagName(token);
    if (name !== undefined && SECRET_FLAG.test(name)) {
      throw new ValidationError(
        `${token.startsWith('--') ? '--' : '-'}${name} is not accepted: secrets come from the environment only (${SECRET_VARIABLES.join(', ')})`,
        [{ path: ['argv', index], message: 'secrets come from the environment only' }],
      );
    }
  });
  try {
    return parseArgs({
      args: [...argv],
      options: FLAG_OPTIONS,
      strict: true,
      allowPositionals: false,
    }).values as FlagValues;
  } catch (error) {
    throw usageError(argv, error);
  }
}

/** The name of a flag token without dashes and value, or `undefined` for a non-flag. */
function flagName(token: string): string | undefined {
  if (!token.startsWith('-') || token === '-' || token === '--') return undefined;
  return token.replace(/^-{1,2}/, '').split('=')[0];
}

/** A usage error that names the offending flag but never repeats a value. */
function usageError(argv: ReadonlyArray<string>, error: unknown): ValidationError {
  const code = (error as { code?: unknown } | undefined)?.code;
  const index = argv.findIndex((token) => {
    const name = flagName(token);
    if (name === undefined) return false;
    return token.startsWith('--')
      ? !Object.hasOwn(FLAG_OPTIONS, name)
      : !(name === 'h' && token === '-h');
  });
  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && index >= 0) {
    const token = argv[index] ?? '';
    const shown = `${token.startsWith('--') ? '--' : '-'}${flagName(token)}`;
    return new ValidationError(`Unknown option ${shown}`, [
      { path: ['argv', index], message: `unknown option ${shown}` },
    ]);
  }
  if (code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') {
    return new ValidationError('Unexpected argument: myna-mcp takes flags only', [
      { path: ['argv'], message: 'unexpected argument' },
    ]);
  }
  return new ValidationError(
    'Invalid arguments: a flag is missing its value, or a switch was given one',
    [{ path: ['argv'], message: 'invalid arguments' }],
  );
}

function resolveTransport(
  flags: FlagValues,
  sources: Record<string, ConfigSource>,
  issues: ValidationIssue[],
): TransportChoice {
  const httpOnly: Array<[FlagName, string]> = [
    ['host', 'httpHost'],
    ['port', 'httpPort'],
    ['path', 'httpPath'],
  ];
  if (flags.http !== true) {
    sources.transport = 'default';
    for (const [flag, key] of httpOnly) {
      sources[key] = 'default';
      if (flags[flag] !== undefined) {
        issues.push({ path: [key], message: `--${flag} applies only with --http` });
      }
    }
    return { kind: 'stdio' };
  }
  sources.transport = 'flag';
  sources.httpHost = flags.host === undefined ? 'default' : 'flag';
  sources.httpPort = flags.port === undefined ? 'default' : 'flag';
  sources.httpPath = flags.path === undefined ? 'default' : 'flag';

  const host = flags.host ?? MYNA_MCP_DEFAULTS.httpHost;
  if (!isLoopbackBindHost(host)) {
    issues.push({ path: ['host'], message: 'the HTTP host must be 127.0.0.1, ::1 or localhost' });
  }
  const port = flags.port === undefined ? MYNA_MCP_DEFAULTS.httpPort : Number(flags.port);
  if (!/^\d+$/.test(flags.port ?? '0') || !Number.isInteger(port) || port < 0 || port > 65_535) {
    issues.push({ path: ['port'], message: 'the HTTP port must be an integer from 0 to 65535' });
  }
  const path = flags.path ?? MYNA_MCP_DEFAULTS.httpPath;
  if (!path.startsWith('/')) {
    issues.push({ path: ['path'], message: 'the HTTP path must start with /' });
  }
  return {
    kind: 'http',
    host: isLoopbackBindHost(host) ? host : '127.0.0.1',
    port,
    path,
  };
}

function parseSwitch(value: string | undefined, issues: ValidationIssue[]): boolean | undefined {
  const text = nonEmpty(value)?.trim().toLowerCase();
  if (text === undefined) return undefined;
  if (text === '1' || text === 'true') return true;
  if (text === '0' || text === 'false') return false;
  issues.push({ path: ['dryRun'], message: 'MYNA_MCP_DRY_RUN must be 1, true, 0 or false' });
  return undefined;
}

function parseInteger(value: string, key: string, issues: ValidationIssue[]): number {
  if (!/^\d+$/.test(value.trim())) {
    issues.push({ path: [key], message: `${key} must be a whole number` });
    return Number.NaN;
  }
  return Number(value.trim());
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function configurationError(issues: ReadonlyArray<ValidationIssue>): ValidationError {
  return new ValidationError(
    `Invalid configuration: ${issues.map((issue) => issue.message).join('; ')}`,
    issues,
  );
}

function writeToStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}
