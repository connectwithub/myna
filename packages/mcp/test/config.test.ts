import { DEFAULT_GRAPH_API_VERSION, ValidationError } from '@mynakit/cloud-api';
import { describe, expect, it, vi } from 'vitest';
import {
  CONFIG_SETTINGS,
  type MynaMcpServerOptions,
  resolveServerSettings,
  SECRET_VARIABLES,
} from '../src/config.js';
import { MYNA_MCP_DEFAULTS, resolveMynaMcpConfig } from '../src/index.js';
import { dryRunEnv, type Env, liveEnv } from './support/env.js';
import {
  APP_SECRET_CANARY,
  expectNoSecrets,
  HTTP_TOKEN_CANARY,
  TOKEN_CANARY,
} from './support/secrets.js';

const list = (value: string) => value.split(',');

/** Settings that have both a variable and a flag: [option, variable, flag, env value, flag value, parse]. */
const SHARED_ROWS: ReadonlyArray<
  readonly [keyof MynaMcpServerOptions, string, string, string, string, (value: string) => unknown]
> = [
  [
    'phoneNumberId',
    'WHATSAPP_PHONE_NUMBER_ID',
    '--phone-number-id',
    '100000000000001',
    '100000000000002',
    String,
  ],
  [
    'businessAccountId',
    'WHATSAPP_BUSINESS_ACCOUNT_ID',
    '--business-account-id',
    '200000000000001',
    '200000000000002',
    String,
  ],
  [
    'graphApiVersion',
    'MYNA_MCP_GRAPH_API_VERSION',
    '--graph-api-version',
    'v24.0',
    'v23.0',
    String,
  ],
  [
    'allowedRecipients',
    'MYNA_MCP_ALLOWED_RECIPIENTS',
    '--allowed-recipients',
    '15550001111,15550002222',
    '15550003333',
    list,
  ],
  [
    'webhookUrl',
    'MYNA_MCP_WEBHOOK_URL',
    '--webhook-url',
    'http://127.0.0.1:3000/webhook',
    'http://localhost:4000/hook',
    String,
  ],
  ['root', 'MYNA_MCP_ROOT', '--root', '/srv/fixtures', '/srv/other', String],
  ['toolsets', 'MYNA_MCP_TOOLSETS', '--toolsets', 'messages,media', 'account', list],
  ['toolTimeoutMs', 'MYNA_MCP_TOOL_TIMEOUT_MS', '--tool-timeout-ms', '5000', '6000', Number],
  [
    'maxSendsPerMinute',
    'MYNA_MCP_MAX_SENDS_PER_MINUTE',
    '--max-sends-per-minute',
    '10',
    '20',
    Number,
  ],
];

/** Settings read from the environment only: the secrets. */
const SECRET_ROWS: ReadonlyArray<readonly [keyof MynaMcpServerOptions, string, string]> = [
  ['accessToken', 'WHATSAPP_TOKEN', TOKEN_CANARY],
  ['appSecret', 'MYNA_APP_SECRET', APP_SECRET_CANARY],
  ['httpToken', 'MYNA_MCP_HTTP_TOKEN', HTTP_TOKEN_CANARY],
];

function validationErrorOf(run: () => unknown): ValidationError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    expectNoSecrets(error);
    return error as ValidationError;
  }
  throw new Error('expected a ValidationError');
}

describe('resolveMynaMcpConfig: precedence', () => {
  describe.each(SHARED_ROWS)('%s (%s, %s)', (key, variable, flag, envValue, flagValue, parse) => {
    it('takes the environment alone', () => {
      const config = resolveMynaMcpConfig({ env: dryRunEnv({ [variable]: envValue }) });
      expect(config.options[key]).toEqual(parse(envValue));
      expect(config.sources[key]).toBe('env');
    });

    it('takes the flag alone', () => {
      const config = resolveMynaMcpConfig({ env: dryRunEnv(), argv: [flag, flagValue] });
      expect(config.options[key]).toEqual(parse(flagValue));
      expect(config.sources[key]).toBe('flag');
    });

    it('prefers the environment to the flag, and says the flag is ignored', () => {
      const config = resolveMynaMcpConfig({
        env: dryRunEnv({ [variable]: envValue }),
        argv: [`${flag}=${flagValue}`],
      });
      expect(config.options[key]).toEqual(parse(envValue));
      expect(config.sources[key]).toBe('env');
      expect(config.warnings.some((warning) => warning.includes(flag))).toBe(true);
    });

    it('falls back to the default', () => {
      const config = resolveMynaMcpConfig({ env: dryRunEnv() });
      expect(config.options[key]).toBeUndefined();
      expect(config.sources[key]).toBe('default');
    });
  });

  describe.each(SECRET_ROWS)('%s (%s)', (key, variable, value) => {
    it('comes from the environment', () => {
      const config = resolveMynaMcpConfig({ env: dryRunEnv({ [variable]: value }) });
      expect(config.options[key]).toBe(value);
      expect(config.sources[key]).toBe('env');
    });

    it('is unset by default, and an empty variable counts as unset', () => {
      for (const env of [dryRunEnv(), dryRunEnv({ [variable]: '' })]) {
        const config = resolveMynaMcpConfig({ env });
        expect(config.options[key]).toBeUndefined();
        expect(config.sources[key]).toBe('default');
      }
    });
  });

  it.each<[string, Env, string[], boolean, string]>([
    ['the variable', { MYNA_MCP_DRY_RUN: '1' }, [], true, 'env'],
    ['the variable as true', { MYNA_MCP_DRY_RUN: 'TRUE' }, [], true, 'env'],
    ['the flag', {}, ['--dry-run'], true, 'flag'],
    [
      'the flag over a variable that says 0',
      { MYNA_MCP_DRY_RUN: '0' },
      ['--dry-run'],
      true,
      'flag',
    ],
    ['both', { MYNA_MCP_DRY_RUN: '1' }, ['--dry-run'], true, 'env'],
    ['a variable that says false', { ...liveEnv(), MYNA_MCP_DRY_RUN: 'false' }, [], false, 'env'],
    ['neither', liveEnv(), [], false, 'default'],
  ])('turns the dry run on from either source: %s', (_label, env, argv, dryRun, source) => {
    const config = resolveMynaMcpConfig({ env, argv });
    expect(config.options.dryRun).toBe(dryRun);
    expect(config.sources.dryRun).toBe(source);
  });

  it('serves stdio unless --http is given', () => {
    const config = resolveMynaMcpConfig({ env: dryRunEnv() });
    expect(config.transport).toEqual({ kind: 'stdio' });
    expect(config.sources).toMatchObject({
      transport: 'default',
      httpHost: 'default',
      httpPort: 'default',
      httpPath: 'default',
    });
  });

  it('serves HTTP with the default address, or the one the flags give', () => {
    expect(resolveMynaMcpConfig({ env: dryRunEnv(), argv: ['--http'] }).transport).toEqual({
      kind: 'http',
      host: MYNA_MCP_DEFAULTS.httpHost,
      port: MYNA_MCP_DEFAULTS.httpPort,
      path: MYNA_MCP_DEFAULTS.httpPath,
    });
    const config = resolveMynaMcpConfig({
      env: dryRunEnv(),
      argv: ['--http', '--host', '::1', '--port', '0', '--path', '/rpc'],
    });
    expect(config.transport).toEqual({ kind: 'http', host: '::1', port: 0, path: '/rpc' });
    expect(config.sources).toMatchObject({
      transport: 'flag',
      httpHost: 'flag',
      httpPort: 'flag',
      httpPath: 'flag',
    });
  });

  it('warns once about an unknown MYNA_MCP_ variable, naming it', () => {
    const config = resolveMynaMcpConfig({ env: dryRunEnv({ MYNA_MCP_TOOLSET: 'messages' }) });
    expect(config.warnings).toHaveLength(1);
    expect(config.warnings[0]).toContain('MYNA_MCP_TOOLSET');
  });

  it('never sets the base URL or fetch, whatever the environment holds', () => {
    const config = resolveMynaMcpConfig({
      env: liveEnv({
        MYNA_MCP_BASE_URL: 'http://127.0.0.1:1',
        MYNA_MCP_FETCH: 'x',
        GRAPH_BASE_URL: 'x',
      }),
    });
    expect(config.options).not.toHaveProperty('baseUrl');
    expect(config.options).not.toHaveProperty('fetch');
  });

  it('answers --help and --version without checking the rest', () => {
    expect(resolveMynaMcpConfig({ env: {}, argv: ['--help'] }).command).toBe('help');
    expect(resolveMynaMcpConfig({ env: {}, argv: ['-h'] }).command).toBe('help');
    expect(resolveMynaMcpConfig({ env: {}, argv: ['--version'] }).command).toBe('version');
    expect(resolveMynaMcpConfig({ env: dryRunEnv() }).command).toBe('serve');
  });

  it('lists every setting with a variable or a flag, and the secrets with no flag', () => {
    for (const setting of CONFIG_SETTINGS) {
      expect(setting.env !== undefined || setting.flag !== undefined, setting.key).toBe(true);
      if (setting.secret) {
        expect(setting.flag, setting.key).toBeUndefined();
        expect(SECRET_VARIABLES).toContain(setting.env);
      }
    }
    expect(CONFIG_SETTINGS.map((setting) => setting.key)).toEqual([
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
      'transport',
      'httpHost',
      'httpPort',
      'httpPath',
    ]);
  });
});

describe('resolveMynaMcpConfig: secrets come from the environment only', () => {
  it.each([
    ['--token', TOKEN_CANARY],
    ['--access-token', TOKEN_CANARY],
    ['--app-secret', APP_SECRET_CANARY],
    ['--http-token', HTTP_TOKEN_CANARY],
  ])('refuses %s without repeating its value', (flag, canary) => {
    for (const argv of [[flag, canary], [`${flag}=${canary}`]]) {
      const error = validationErrorOf(() => resolveMynaMcpConfig({ env: dryRunEnv(), argv }));
      expect(error.message).toContain(flag);
      expect(error.message).toContain('environment');
    }
  });

  it('refuses any flag named like a secret, even with --help', () => {
    validationErrorOf(() =>
      resolveMynaMcpConfig({ env: {}, argv: ['--help', '--whatsapp-token', TOKEN_CANARY] }),
    );
    validationErrorOf(() => resolveMynaMcpConfig({ env: {}, argv: ['--verify-token=abc'] }));
  });
});

describe('resolveMynaMcpConfig: invalid settings', () => {
  it('names WHATSAPP_TOKEN when live mode has no token', () => {
    const env = liveEnv({ WHATSAPP_TOKEN: undefined });
    const error = validationErrorOf(() => resolveMynaMcpConfig({ env }));
    expect(error.message).toContain('WHATSAPP_TOKEN');
    expect(error.issues.map((issue) => issue.path)).toEqual([['accessToken']]);
  });

  it('names WHATSAPP_PHONE_NUMBER_ID when live mode has no phone-number id', () => {
    const env = liveEnv({ WHATSAPP_PHONE_NUMBER_ID: undefined });
    const error = validationErrorOf(() => resolveMynaMcpConfig({ env }));
    expect(error.message).toContain('WHATSAPP_PHONE_NUMBER_ID');
    expect(error.issues.map((issue) => issue.path)).toEqual([['phoneNumberId']]);
  });

  it('points at each bad allow-list entry by index, without repeating it', () => {
    const env = liveEnv({
      MYNA_MCP_ALLOWED_RECIPIENTS: 'abc, 12345 ,123456789012345678901,+1 (555) 000-1111',
    });
    const error = validationErrorOf(() => resolveMynaMcpConfig({ env }));
    expect(error.issues.map((issue) => issue.path)).toEqual([
      ['allowedRecipients', 0],
      ['allowedRecipients', 1],
      ['allowedRecipients', 2],
    ]);
    expect(error.message).not.toContain('12345');
  });

  it('accepts business-scoped user ids in the allow list, and points at a lowercase one by index', () => {
    const env = liveEnv({
      MYNA_MCP_ALLOWED_RECIPIENTS: ' US.abc123 ,+1 (555) 000-1111, us.abc123 ,GB.ENT.xyz789',
    });
    const error = validationErrorOf(() => resolveMynaMcpConfig({ env }));
    expect(error.issues.map((issue) => issue.path)).toEqual([['allowedRecipients', 2]]);
    expect(error.message).not.toContain('us.abc123');

    const ok = resolveMynaMcpConfig({
      env: liveEnv({ MYNA_MCP_ALLOWED_RECIPIENTS: ' US.abc123 ,+1 (555) 000-1111,GB.ENT.xyz789' }),
    });
    expect(ok.options.allowedRecipients).toEqual([
      'US.abc123',
      '+1 (555) 000-1111',
      'GB.ENT.xyz789',
    ]);
  });

  it('fails closed on an allow list that is set but holds no entries', () => {
    for (const value of [' , ', '']) {
      const error = validationErrorOf(() =>
        resolveMynaMcpConfig({ env: liveEnv({ MYNA_MCP_ALLOWED_RECIPIENTS: value }) }),
      );
      expect(error.issues.map((issue) => issue.path)).toEqual([['allowedRecipients']]);
    }
  });

  it.each<[string, Env, string[], ReadonlyArray<PropertyKey>]>([
    [
      'a webhook URL off this machine',
      liveEnv({ MYNA_MCP_WEBHOOK_URL: 'http://example.com/hook' }),
      [],
      ['webhookUrl'],
    ],
    ['a port out of range', dryRunEnv(), ['--http', '--port', '70000'], ['port']],
    ['a port that is not a number', dryRunEnv(), ['--http', '--port', 'abc'], ['port']],
    [
      'a Graph API version without v and minor',
      liveEnv({ MYNA_MCP_GRAPH_API_VERSION: '25' }),
      [],
      ['graphApiVersion'],
    ],
    ['an HTTP host that is not loopback', dryRunEnv(), ['--http', '--host', '0.0.0.0'], ['host']],
    ['an HTTP path without a leading slash', dryRunEnv(), ['--http', '--path', 'mcp'], ['path']],
    ['an HTTP flag without --http', dryRunEnv(), ['--port', '9000'], ['httpPort']],
    ['an unknown toolset', dryRunEnv({ MYNA_MCP_TOOLSETS: 'messages,nope' }), [], ['toolsets', 1]],
    ['a tool timeout out of range', dryRunEnv(), ['--tool-timeout-ms', '999'], ['toolTimeoutMs']],
    [
      'a tool timeout that is not a number',
      dryRunEnv({ MYNA_MCP_TOOL_TIMEOUT_MS: '5s' }),
      [],
      ['toolTimeoutMs'],
    ],
    [
      'a send limit out of range',
      dryRunEnv({ MYNA_MCP_MAX_SENDS_PER_MINUTE: '601' }),
      [],
      ['maxSendsPerMinute'],
    ],
    [
      'a dry-run switch that is not 1, true, 0 or false',
      liveEnv({ MYNA_MCP_DRY_RUN: 'yes' }),
      [],
      ['dryRun'],
    ],
    ['live HTTP without a bearer token', liveEnv(), ['--http'], ['httpToken']],
    [
      'an HTTP token that is too short',
      dryRunEnv({ MYNA_MCP_HTTP_TOKEN: 'short' }),
      [],
      ['httpToken'],
    ],
  ])('refuses %s', (_label, env, argv, path) => {
    const error = validationErrorOf(() => resolveMynaMcpConfig({ env, argv }));
    expect(error.issues.map((issue) => issue.path)).toContainEqual(path);
  });

  it('names MYNA_MCP_HTTP_TOKEN when live HTTP has no token, and accepts a dry run without one', () => {
    const error = validationErrorOf(() =>
      resolveMynaMcpConfig({ env: liveEnv(), argv: ['--http'] }),
    );
    expect(error.message).toContain('MYNA_MCP_HTTP_TOKEN');
    const live = resolveMynaMcpConfig({
      env: liveEnv({ MYNA_MCP_HTTP_TOKEN: HTTP_TOKEN_CANARY }),
      argv: ['--http'],
    });
    expect(live.transport.kind).toBe('http');
    expect(resolveMynaMcpConfig({ env: dryRunEnv(), argv: ['--http'] }).transport.kind).toBe(
      'http',
    );
  });

  it('names an unknown flag without its value', () => {
    const error = validationErrorOf(() =>
      resolveMynaMcpConfig({ env: dryRunEnv(), argv: ['--tokn-ish=private-value'] }),
    );
    expect(error.message).toBe('Unknown option --tokn-ish');
    expect(error.message).not.toContain('private-value');
  });

  it('refuses positional arguments without repeating them', () => {
    const error = validationErrorOf(() =>
      resolveMynaMcpConfig({ env: dryRunEnv(), argv: ['private-value'] }),
    );
    expect(error.message).not.toContain('private-value');
  });

  it('refuses a flag without its value, and a switch with one', () => {
    validationErrorOf(() => resolveMynaMcpConfig({ env: dryRunEnv(), argv: ['--port'] }));
    validationErrorOf(() => resolveMynaMcpConfig({ env: dryRunEnv(), argv: ['--dry-run=1'] }));
  });

  it('reports every problem at once', () => {
    const error = validationErrorOf(() =>
      resolveMynaMcpConfig({
        env: { MYNA_MCP_GRAPH_API_VERSION: '25', MYNA_MCP_WEBHOOK_URL: 'http://example.com' },
      }),
    );
    expect(error.issues.map((issue) => issue.path)).toEqual([
      ['accessToken'],
      ['phoneNumberId'],
      ['graphApiVersion'],
      ['webhookUrl'],
    ]);
  });
});

describe('resolveServerSettings', () => {
  const cwd = '/work/project';

  it('applies the defaults to a dry run', () => {
    const settings = resolveServerSettings({ dryRun: true }, cwd);
    expect(settings).toMatchObject({
      mode: 'dry_run',
      accessToken: undefined,
      graphApiVersion: DEFAULT_GRAPH_API_VERSION,
      allowList: undefined,
      root: cwd,
      toolsets: ['messages', 'media', 'templates', 'account', 'simulator'],
      toolTimeoutMs: MYNA_MCP_DEFAULTS.toolTimeoutMs,
      maxSendsPerMinute: MYNA_MCP_DEFAULTS.maxSendsPerMinute,
      maxConcurrentCalls: MYNA_MCP_DEFAULTS.maxConcurrentCalls,
      maxInlineBytes: MYNA_MCP_DEFAULTS.maxInlineBytes,
    });
    expect(Object.isFrozen(settings)).toBe(true);
  });

  it('keeps the given values and normalises the allow list, toolsets and root', () => {
    const settings = resolveServerSettings(
      {
        accessToken: TOKEN_CANARY,
        phoneNumberId: '100000000000001',
        allowedRecipients: ['+1 (555) 000-1111', '15550001111', '15550002222', ' US.abc123 '],
        toolsets: ['simulator', 'messages', 'simulator'],
        root: 'fixtures',
        toolTimeoutMs: 1_000,
      },
      cwd,
    );
    expect(settings.mode).toBe('live');
    expect(settings.allowList?.phones).toEqual(['15550001111', '15550002222']);
    expect(settings.allowList?.userIds).toEqual(['US.abc123']);
    expect(settings.toolsets).toEqual(['messages', 'simulator']);
    expect(settings.root).toBe('/work/project/fixtures');
    expect(settings.toolTimeoutMs).toBe(1_000);
  });

  it('logs to stderr by default', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      resolveServerSettings({ dryRun: true }, cwd).log('a line');
      expect(write).toHaveBeenCalledWith('a line\n');
    } finally {
      write.mockRestore();
    }
  });

  it.each<[string, MynaMcpServerOptions, ReadonlyArray<PropertyKey>]>([
    [
      'an unknown option',
      { dryRun: true, allowList: ['1'] } as MynaMcpServerOptions,
      ['allowList'],
    ],
    ['an unknown toolset', { dryRun: true, toolsets: ['nope' as 'messages'] }, ['toolsets', 0]],
    ['an empty allow list', { dryRun: true, allowedRecipients: [] }, ['allowedRecipients']],
    [
      'a webhook URL off this machine',
      { dryRun: true, webhookUrl: 'http://example.com/hook' },
      ['webhookUrl'],
    ],
    ['a Graph API version without v', { dryRun: true, graphApiVersion: '25' }, ['graphApiVersion']],
    ['a fractional concurrency', { dryRun: true, maxConcurrentCalls: 1.5 }, ['maxConcurrentCalls']],
    ['no inline bytes', { dryRun: true, maxInlineBytes: 0 }, ['maxInlineBytes']],
    ['a base URL that is not http', { dryRun: true, baseUrl: 'ftp://example.com' }, ['baseUrl']],
    ['a non-function fetch', { dryRun: true, fetch: 'x' as unknown as typeof fetch }, ['fetch']],
    ['a non-function log', { dryRun: true, log: 'x' as unknown as () => void }, ['log']],
    ['a non-boolean dry run', { dryRun: 'yes' as unknown as boolean }, ['dryRun']],
    [
      'a token that is not a string',
      { dryRun: true, accessToken: 1 as unknown as string },
      ['accessToken'],
    ],
    ['an empty root', { dryRun: true, root: '' }, ['root']],
    ['a short HTTP token', { dryRun: true, httpToken: 'short' }, ['httpToken']],
    ['live mode without a token', { phoneNumberId: '1' }, ['accessToken']],
  ])('refuses %s', (_label, options, path) => {
    const error = validationErrorOf(() => resolveServerSettings(options, cwd));
    expect(error.issues.map((issue) => issue.path)).toContainEqual(path);
  });

  it('never puts a secret into an issue', () => {
    validationErrorOf(() =>
      resolveServerSettings(
        { dryRun: true, httpToken: HTTP_TOKEN_CANARY.slice(0, 20), accessToken: TOKEN_CANARY },
        cwd,
      ),
    );
  });
});
