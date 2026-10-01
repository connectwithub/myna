import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

let harness: Harness | undefined;
let release: (() => void) | undefined;
afterEach(async () => {
  release?.();
  release = undefined;
  if (harness !== undefined) expectNoSecrets(harness.logs.lines);
  await harness?.close();
  harness = undefined;
});

const live = (options: Parameters<typeof startHarness>[0] = {}) =>
  startHarness({
    live: true,
    ...options,
    fake: { accessToken: TOKEN_CANARY, ...options.fake },
  });

const SENDS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['send_text', { body: 'Hi' }],
  ['send_template', { name: 'hello_world', language: 'en_US' }],
  ['send_image', { link: 'https://example.com/a.png' }],
  ['send_video', { link: 'https://example.com/a.mp4' }],
  ['send_document', { link: 'https://example.com/a.pdf' }],
  ['send_audio', { link: 'https://example.com/a.ogg' }],
  ['send_sticker', { link: 'https://example.com/a.webp' }],
  ['send_reply_buttons', { body: 'Pick', buttons: [{ id: 'a', title: 'A' }] }],
  [
    'send_list',
    { body: 'Pick', buttonText: 'Open', sections: [{ rows: [{ id: 'a', title: 'A' }] }] },
  ],
  ['send_cta_url', { body: 'Visit', displayText: 'Open', url: 'https://example.com' }],
  ['send_reaction', { messageId: 'wamid.R', emoji: '👍' }],
  ['send_location', { latitude: 1, longitude: 2 }],
  ['send_contacts', { contacts: [{ name: { formatted_name: 'Ada' } }] }],
];

describe('the allow list, on every send tool', () => {
  it.each(SENDS)(
    '%s sends to a listed number in either spelling and refuses any other',
    async (tool, args) => {
      harness = await live({ server: { allowedRecipients: ['+1 (555) 000-1111'] } });
      for (const to of ['15550001111', '+15550001111']) {
        const before = harness.graph.accepted.length;
        const outcome = await harness.call(tool, { to, ...args });
        expect(outcome.isError, `${to}: ${outcome.summary}`).toBe(false);
        expect(harness.graph.accepted).toHaveLength(before + 1);
      }

      const requests = harness.graph.requests.length;
      const refused = await harness.call(tool, { to: '15550002222', ...args });
      expect(refused.json).toMatchObject({
        error: { kind: 'recipient_not_allowed', deliveryUnknown: false, retryable: false, tool },
      });
      expect(refused.summary).toContain('MYNA_MCP_ALLOWED_RECIPIENTS');
      expect(harness.graph.requests).toHaveLength(requests);
      expectNoSecrets(refused.result);
    },
  );

  it.each(SENDS)('%s refuses a call without a recipient, with no request', async (tool, args) => {
    harness = await live({ server: { allowedRecipients: ['15550001111'] } });
    const outcome = await harness.call(tool, args);
    expect(outcome.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
  });

  it('refuses a refused send without counting it against the send window', async () => {
    harness = await live({ server: { allowedRecipients: ['15550001111'], maxSendsPerMinute: 1 } });
    for (let i = 0; i < 3; i++) {
      const refused = await harness.call('send_text', { to: '15550002222', body: 'Hi' });
      expect(refused.json).toMatchObject({ error: { kind: 'recipient_not_allowed' } });
    }
    const sent = await harness.call('send_text', { to: '15550001111', body: 'Hi' });
    expect(sent.isError, sent.summary).toBe(false);
  });

  it('lets mark_read through, since it names no recipient', async () => {
    harness = await live({ server: { allowedRecipients: ['15550001111'] } });
    const outcome = await harness.call('mark_read', { messageId: 'wamid.R' });
    expect(outcome.isError, outcome.summary).toBe(false);
  });

  it('warns once at start, and doctor warns too, when a live server has no allow list', async () => {
    harness = await live();
    expect(harness.logs.matching('myna-mcp warn:')).toHaveLength(1);
    const outcome = await harness.call('doctor');
    const checks = (outcome.structured?.checks ?? []) as Array<{ id: string; status: string }>;
    expect(checks.find((check) => check.id === 'allow_list')?.status).toBe('warn');
  });

  it('does not warn when there is an allow list', async () => {
    harness = await live({ server: { allowedRecipients: ['15550001111'] } });
    expect(harness.logs.matching('myna-mcp warn:')).toEqual([]);
  });

  it('refuses in a dry run exactly what it would refuse live', async () => {
    harness = await startHarness({ server: { allowedRecipients: ['15550001111'] } });
    const refused = await harness.call('send_text', { to: '15550002222', body: 'Hi' });
    expect(refused.json).toMatchObject({
      error: { kind: 'recipient_not_allowed', mode: 'dry_run' },
    });
    expect(harness.graph.requests).toEqual([]);
  });
});

describe('Meta’s limits', () => {
  it('reports a rate limit after Meta’s retry, with how long to wait', async () => {
    harness = await live();
    harness.graph.failNext(
      { kind: 'meta-error', status: 429, code: 130429, retryAfterSeconds: 2 },
      { times: 2 },
    );
    const outcome = await harness.call('send_text', { to: '15550001111', body: 'Hi' });
    expect(outcome.json).toMatchObject({
      error: {
        kind: 'meta',
        code: 130429,
        category: 'rate_limit',
        retryable: true,
        retryAfterMs: 2000,
        deliveryUnknown: false,
      },
    });
    expect(harness.graph.requests).toHaveLength(2);
    expect(harness.graph.accepted).toEqual([]);
  }, 15_000);

  it('carries Meta’s details, and the hint for the code', async () => {
    harness = await live({ fake: { allowedRecipients: ['15550001111'] } });
    const outcome = await harness.call('send_text', { to: '15550002222', body: 'Hi' });
    const error = (outcome.json as { error: { details?: string; hint?: string } }).error;
    expect(error.details).toContain('not in allowed list');
    expect(error.hint).toMatch(/allow list/i);
  });
});

/** A fetch that passes everything to the real one, except where `intercept` answers. */
function wrapFetch(
  intercept: (url: URL, init: RequestInit | undefined) => Promise<Response | undefined>,
): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return (await intercept(url, init)) ?? fetch(input, init);
  };
}

describe('a send whose answer cannot be trusted', () => {
  it('is delivery_unknown when Meta answers 200 without a message id', async () => {
    harness = await live({
      server: {
        fetch: wrapFetch(async (url, init) =>
          init?.method === 'POST' && url.pathname.endsWith('/messages')
            ? Response.json({ messaging_product: 'whatsapp' })
            : undefined,
        ),
      },
    });
    const outcome = await harness.call('send_text', { to: '15550001111', body: 'Hi' });
    expect(outcome.json).toMatchObject({
      error: { kind: 'delivery_unknown', deliveryUnknown: true, retryable: false },
    });
    expect(outcome.summary).toContain('Do not resend automatically');
  });

  it('is delivery_unknown when the tool times out after the send started', async () => {
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness = await live({
      server: {
        toolTimeoutMs: 1_000,
        fetch: wrapFetch(async (url, init) => {
          if (init?.method === 'POST' && url.pathname.endsWith('/messages')) {
            await held;
            return Response.json({ messaging_product: 'whatsapp' });
          }
          return undefined;
        }),
      },
    });
    const outcome = await harness.call('send_text', { to: '15550001111', body: 'Hi' });
    expect(outcome.json).toMatchObject({
      error: { kind: 'delivery_unknown', deliveryUnknown: true, retryable: false },
    });
  }, 15_000);

  it('is a retryable timeout, not delivery_unknown, for a read that takes too long', async () => {
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness = await live({
      server: {
        toolTimeoutMs: 1_000,
        fetch: wrapFetch(async (url, init) => {
          if (init?.method === 'GET' && url.pathname.endsWith('/300000000000001')) {
            await held;
            return Response.json({});
          }
          return undefined;
        }),
      },
    });
    const outcome = await harness.call('get_media', { mediaId: '300000000000001' });
    expect(outcome.json).toMatchObject({ error: { kind: 'timeout', retryable: true } });
    expect(outcome.json).not.toHaveProperty('error.deliveryUnknown');
  }, 15_000);
});
