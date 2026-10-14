import {
  MetaApiError,
  NetworkError,
  type SentMessage,
  UnexpectedResponseError,
  ValidationError,
} from '@mynakit/cloud-api';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import * as z from 'zod';
import type { Catalog } from '../src/context.js';
import { findErrorNote } from '../src/knowledge/error-notes.js';
import type { ToolName } from '../src/names.js';
import { type AnyToolDefinition, defineTool } from '../src/registry.js';
import {
  DRY_RUN_PREFIX,
  type FailureContext,
  finishSummary,
  metaMessage,
  renderError,
  renderSuccess,
  SendResultSchema,
  SUMMARY_MAX_LENGTH,
  sendSummary,
  summarizeError,
  TOOL_ERROR_KINDS,
  type ToolErrorBody,
  type ToolErrorKind,
  ToolFailure,
  timeoutErrorBody,
  toErrorBody,
  toSendResult,
} from '../src/results.js';
import { type Harness, startHarness } from './support/harness.js';

const SEND: FailureContext = { tool: 'send_text', mode: 'live', sends: true };
const READ: FailureContext = { tool: 'get_media', mode: 'live', sends: false };

const ERROR_BODY_KEYS = [
  'kind',
  'message',
  'retryable',
  'tool',
  'mode',
  'deliveryUnknown',
  'code',
  'subcode',
  'category',
  'details',
  'fbtraceId',
  'httpStatus',
  'retryAfterMs',
  'issues',
  'hint',
];

const sent: SentMessage = {
  id: 'wamid.ABC',
  waId: '15550001111',
  userId: undefined,
  messageStatus: undefined,
  response: { messaging_product: 'whatsapp', contacts: [], messages: [{ id: 'wamid.ABC' }] },
};

describe('toErrorBody', () => {
  it('keeps the kind and fields of a ToolFailure, with each kind’s default advice', () => {
    expect(toErrorBody(new ToolFailure('config', 'Set X.', { hint: 'h' }), READ)).toEqual({
      kind: 'config',
      message: 'Set X.',
      retryable: false,
      tool: 'get_media',
      mode: 'live',
      hint: 'h',
    });
    for (const kind of ['network', 'local_rate_limit', 'timeout'] as const) {
      expect(toErrorBody(new ToolFailure(kind, 'm'), READ).retryable, kind).toBe(true);
    }
    expect(
      toErrorBody(
        new ToolFailure('endpoint_rejected', 'm', { httpStatus: 401, retryable: true }),
        READ,
      ),
    ).toMatchObject({ httpStatus: 401, retryable: true });
    expect(
      toErrorBody(new ToolFailure('delivery_unknown', 'm', { retryable: true }), SEND),
    ).toMatchObject({ retryable: false, deliveryUnknown: true });
  });

  it('marks a refused send as not sent', () => {
    expect(toErrorBody(new ToolFailure('recipient_not_allowed', 'No.'), SEND)).toMatchObject({
      kind: 'recipient_not_allowed',
      deliveryUnknown: false,
    });
    expect(toErrorBody(new ToolFailure('config', 'No.'), READ)).not.toHaveProperty(
      'deliveryUnknown',
    );
  });

  it('keeps Meta’s code, category and details, and adds a hint', () => {
    const error = MetaApiError.from({
      code: 130429,
      subcode: 2494055,
      message: '(#130429) Rate limit hit',
      httpStatus: 429,
      details: 'Cloud API message throughput has been reached.',
      fbtraceId: 'trace',
      retryAfterMs: 2_000,
    });
    // 130429 has its own note, so its hint wins over the rate-limit category's.
    const hint = findErrorNote(130429)?.hint;
    expect(hint).toContain('Slow down');
    expect(toErrorBody(error, SEND)).toEqual({
      kind: 'meta',
      message: '(#130429) Rate limit hit',
      retryable: true,
      tool: 'send_text',
      mode: 'live',
      deliveryUnknown: false,
      code: 130429,
      subcode: 2494055,
      category: 'rate_limit',
      details: 'Cloud API message throughput has been reached.',
      fbtraceId: 'trace',
      httpStatus: 429,
      retryAfterMs: 2_000,
      hint,
    });
  });

  it('makes a send without an answer delivery_unknown, and any other call network', () => {
    const dropped = new NetworkError('socket hang up', { deliveryUnknown: true });
    expect(toErrorBody(dropped, SEND)).toMatchObject({
      kind: 'delivery_unknown',
      retryable: false,
      deliveryUnknown: true,
    });
    const gateway = new NetworkError('Bad gateway', { deliveryUnknown: false, httpStatus: 502 });
    expect(toErrorBody(gateway, READ)).toMatchObject({
      kind: 'network',
      retryable: true,
      httpStatus: 502,
    });
    expect(toErrorBody(gateway, READ)).not.toHaveProperty('deliveryUnknown');
  });

  it('makes a send answered without a message id delivery_unknown', () => {
    const error = new UnexpectedResponseError('no messages', { httpStatus: 200, responseBody: {} });
    expect(toErrorBody(error, SEND)).toMatchObject({
      kind: 'delivery_unknown',
      deliveryUnknown: true,
      httpStatus: 200,
    });
    expect(toErrorBody(error, READ).kind).toBe('internal');
  });

  it('lists validation issues with plain paths', () => {
    const error = new ValidationError('Invalid buttons', [
      { path: ['buttons', 1, Symbol.for('id')], message: 'duplicate id' },
    ]);
    expect(toErrorBody(error, SEND)).toMatchObject({
      kind: 'validation',
      retryable: false,
      deliveryUnknown: false,
      issues: [{ path: ['buttons', 1, 'Symbol(id)'], message: 'duplicate id' }],
    });
  });

  it('hides anything unexpected behind internal', () => {
    expect(toErrorBody(new Error('stack details'), READ)).toEqual({
      kind: 'internal',
      message: 'internal error; see the server log',
      retryable: false,
      tool: 'get_media',
      mode: 'live',
    });
  });
});

describe('metaMessage', () => {
  it('gives Meta’s own message, without the code cloud-api appends', () => {
    const error = MetaApiError.from({
      code: 100,
      subcode: 33,
      message: 'Unsupported get request.',
    });
    expect(error.message).toContain('(Meta error 100/33)');
    expect(metaMessage(error)).toBe('Unsupported get request.');
    const withBody = MetaApiError.from({
      code: 190,
      message: 'ignored',
      body: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 },
    });
    expect(metaMessage(withBody)).toBe('Invalid OAuth access token.');
  });
});

describe('timeoutErrorBody', () => {
  it('makes a send whose request started delivery_unknown', () => {
    expect(timeoutErrorBody(SEND, true, 1_000)).toMatchObject({
      kind: 'delivery_unknown',
      retryable: false,
      deliveryUnknown: true,
    });
  });

  it('makes anything else a retryable timeout', () => {
    expect(timeoutErrorBody(SEND, false, 1_000)).toMatchObject({
      kind: 'timeout',
      retryable: true,
      deliveryUnknown: false,
    });
    expect(timeoutErrorBody(READ, true, 1_000)).toMatchObject({ kind: 'timeout', retryable: true });
  });
});

describe('summaries', () => {
  const body = (fields: Partial<ToolErrorBody>): ToolErrorBody => ({
    kind: 'internal',
    message: 'm',
    retryable: false,
    tool: 't',
    mode: 'live',
    ...fields,
  });

  it('state the code, category, details and hint of a Meta error, and that nothing was sent', () => {
    expect(
      summarizeError(
        body({
          kind: 'meta',
          code: 100,
          subcode: 33,
          category: 'permanent',
          message: 'Unsupported get request.',
          details: 'Object does not exist',
          deliveryUnknown: false,
          hint: 'Check the id.',
        }),
      ),
    ).toBe(
      'Meta error 100/33, permanent: Unsupported get request (Object does not exist). Nothing was sent. Check the id.',
    );
  });

  it('state the resend rule for delivery_unknown', () => {
    const text = summarizeError(body({ kind: 'delivery_unknown', message: 'No answer.' }));
    expect(text).toContain('Do not resend automatically');
  });

  it('list validation issues by path', () => {
    expect(
      summarizeError(
        body({
          kind: 'validation',
          issues: [{ path: ['buttons', 1, 'id'], message: 'duplicate' }],
        }),
      ),
    ).toBe('Invalid input: buttons.1.id: duplicate.');
    expect(summarizeError(body({ kind: 'validation', message: 'Bad.', issues: [] }))).toBe(
      'Invalid input: Bad..',
    );
  });

  it('say when to retry after the local limit', () => {
    expect(
      summarizeError(
        body({
          kind: 'local_rate_limit',
          message: 'Limit reached.',
          retryAfterMs: 1_500,
          deliveryUnknown: false,
        }),
      ),
    ).toBe('Limit reached. Nothing was sent. Try again in 2 s.');
  });

  it('point to the log for internal errors, and repeat message and hint otherwise', () => {
    expect(summarizeError(body({}))).toBe('Internal error; see the server log.');
    expect(summarizeError(body({ kind: 'config', message: 'Set X.', hint: 'Then restart.' }))).toBe(
      'Set X. Then restart.',
    );
  });

  it('start with [dry run] in a dry run and stay within the cap', () => {
    expect(finishSummary('Done.', 'dry_run')).toBe(`${DRY_RUN_PREFIX}Done.`);
    expect(finishSummary('Done.', 'live')).toBe('Done.');
    const long = finishSummary('x'.repeat(500), 'dry_run');
    expect(long).toHaveLength(SUMMARY_MAX_LENGTH);
    expect(long.endsWith('…')).toBe(true);
  });

  it('name what was sent and say that acceptance is not delivery', () => {
    expect(sendSummary('Text message', sent)).toBe(
      'Text message accepted as wamid.ABC. Acceptance is not delivery: delivered and read arrive as status webhooks.',
    );
  });
});

describe('rendering', () => {
  it('puts the summary first and the structured content as JSON second', () => {
    const result = renderSuccess({ mode: 'dry_run', ok: true }, 'Fine.', 'dry_run', [
      { type: 'text', text: 'extra' },
    ]);
    expect(result).toEqual({
      content: [
        { type: 'text', text: '[dry run] Fine.' },
        { type: 'text', text: '{"mode":"dry_run","ok":true}' },
        { type: 'text', text: 'extra' },
      ],
      structuredContent: { mode: 'dry_run', ok: true },
    });
  });

  it('renders an error with no structured content', () => {
    const errorBody: ToolErrorBody = {
      kind: 'config',
      message: 'Set X.',
      retryable: false,
      tool: 'doctor',
      mode: 'live',
    };
    expect(renderError(errorBody)).toEqual({
      isError: true,
      content: [
        { type: 'text', text: 'Set X.' },
        { type: 'text', text: JSON.stringify({ error: errorBody }) },
      ],
    });
  });

  it('builds a send result from what cloud-api returned', () => {
    expect(toSendResult(sent, { to: '+15550001111' })).toEqual({
      accepted: true,
      deliveryUnknown: false,
      messageId: 'wamid.ABC',
      to: '+15550001111',
      waId: '15550001111',
    });
    expect(SendResultSchema.parse({ ...toSendResult(sent, { to: '1' }) })).toBeTruthy();
  });

  it('echoes the recipient a send named, and the user id Meta returned for it', () => {
    const toUser: SentMessage = { ...sent, waId: undefined, userId: 'US.abc123' };
    const result = toSendResult(toUser, { recipient: 'US.abc123' });
    expect(result).toEqual({
      accepted: true,
      deliveryUnknown: false,
      messageId: 'wamid.ABC',
      recipient: 'US.abc123',
      userId: 'US.abc123',
    });
    expect(result).not.toHaveProperty('to');
    expect(result).not.toHaveProperty('waId');
    expect(SendResultSchema.parse(result)).toEqual(result);
  });

  it('echoes only what exists: no id Meta did not return, and the target as given', () => {
    const bare: SentMessage = { ...sent, waId: undefined, userId: undefined };
    expect(toSendResult(bare, { to: ' +1 555 ' })).toEqual({
      accepted: true,
      deliveryUnknown: false,
      messageId: 'wamid.ABC',
      to: ' +1 555 ',
    });
    expect(
      toSendResult({ ...bare, messageStatus: 'accepted' }, { recipient: 'GB.ENT.x1' }),
    ).toEqual({
      accepted: true,
      deliveryUnknown: false,
      messageId: 'wamid.ABC',
      recipient: 'GB.ENT.x1',
      messageStatus: 'accepted',
    });
  });

  it('lists every error kind once', () => {
    expect(new Set(TOOL_ERROR_KINDS).size).toBe(14);
    expectTypeOf<(typeof TOOL_ERROR_KINDS)[number]>().toEqualTypeOf<ToolErrorKind>();
  });
});

// Synthetic tools, one per outcome, served through the real pipeline and called
// through the SDK client, which validates structured content against the output schema.

const outcomes = new Map<string, () => Promise<never>>([
  ...TOOL_ERROR_KINDS.filter((kind) => kind !== 'internal' && kind !== 'timeout').map(
    (kind) =>
      [
        `failure:${kind}`,
        async () => {
          throw new ToolFailure(kind, `A ${kind} failure.`);
        },
      ] as const,
  ),
  [
    'meta',
    async () => {
      throw MetaApiError.from({ code: 131030, message: 'Recipient not allowed', httpStatus: 400 });
    },
  ],
  [
    'network',
    async () => {
      throw new NetworkError('socket hang up', { deliveryUnknown: false });
    },
  ],
  [
    'validation',
    async () => {
      throw new ValidationError('Invalid', [{ path: ['x'], message: 'bad' }]);
    },
  ],
  [
    'internal',
    async () => {
      throw new Error('unexpected');
    },
  ],
  ['timeout', () => new Promise<never>(() => {})],
]);

let current: (() => Promise<never>) | undefined;

const syntheticGet = defineTool({
  name: 'get_media',
  toolset: 'media',
  title: 'Synthetic read',
  description: 'Succeeds with an id, or fails as the test asks.',
  input: z.object({ fail: z.string().optional() }),
  output: z.object({ mediaId: z.string(), size: z.number() }),
  hints: 'read',
  sends: false,
  run: async (input) => {
    if (input.fail !== undefined)
      return (outcomes.get(input.fail) ?? (current as () => Promise<never>))();
    return { structured: { mediaId: 'm-1', size: 3 }, summary: 'Read media m-1.' };
  },
});

const syntheticSend = defineTool({
  name: 'send_text',
  toolset: 'messages',
  title: 'Synthetic send',
  description: 'Accepts, or fails as the test asks.',
  input: z.object({ to: z.string(), fail: z.string().optional() }),
  output: SendResultSchema,
  hints: 'send',
  sends: true,
  run: async (input) => {
    if (input.fail !== undefined) return (outcomes.get(input.fail) as () => Promise<never>)();
    return {
      structured: toSendResult(sent, { to: input.to }),
      summary: sendSummary('Text', sent),
    };
  },
});

const catalog: Catalog = {
  tools: [syntheticGet, syntheticSend] as ReadonlyArray<AnyToolDefinition>,
  resources: [],
  prompts: [],
};

describe('results through the SDK client', () => {
  let harness: Harness;
  beforeAll(async () => {
    harness = await startHarness({
      live: true,
      catalog,
      server: { toolTimeoutMs: 1_000 },
    });
  });
  afterAll(async () => {
    await harness.close();
  });

  it.each<[ToolName, Record<string, unknown>]>([
    ['get_media', {}],
    ['send_text', { to: '15550001111' }],
  ])('%s succeeds with mode, a short summary and the same JSON', async (name, args) => {
    const outcome = await harness.call(name, args);
    expect(outcome.isError).toBe(false);
    expect(outcome.structured).toMatchObject({ mode: 'live' });
    expect(outcome.summary.length).toBeLessThanOrEqual(SUMMARY_MAX_LENGTH);
    expect(outcome.json).toEqual(outcome.structured);
  });

  it.each([...outcomes.keys()])(
    'renders %s as an error result that the client accepts',
    async (outcome) => {
      for (const name of ['get_media', 'send_text'] as const) {
        const result = await harness.call(name, { to: '15550001111', fail: outcome });
        expect(result.isError).toBe(true);
        expect(result.result.structuredContent).toBeUndefined();
        const error = (result.json as { error: ToolErrorBody }).error;
        expect(Object.keys(result.json as object)).toEqual(['error']);
        for (const key of Object.keys(error)) expect(ERROR_BODY_KEYS).toContain(key);
        expect(TOOL_ERROR_KINDS).toContain(error.kind);
        expect(error.tool).toBe(name);
        if (name === 'send_text') expect(typeof error.deliveryUnknown).toBe('boolean');
      }
    },
    10_000,
  );

  it('logs one line per call, with the outcome and the id', async () => {
    harness.logs.clear();
    await harness.call('get_media', {});
    await harness.call('get_media', { fail: 'meta' });
    expect(harness.logs.lines).toEqual([
      expect.stringMatching(/^myna-mcp info: tool get_media ok \d+ms mediaId=m-1$/),
      expect.stringMatching(/^myna-mcp info: tool get_media meta \d+ms code=131030$/),
    ]);
  });
});
