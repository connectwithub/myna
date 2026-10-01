import { isDeepStrictEqual } from 'node:util';
import { WebhookPayloadSchema } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { toWebhookEvents, type WebhookEventName, WebhookRouter } from '../src/index.js';
import { computeSignature } from '../src/signature.js';
import type { RecordedWebhook } from '../src/simulator/types.js';
import { loadFixtures } from './support/fixtures.js';

// Recorded webhooks from a real Meta app (written by the recorder in
// webhooks.live.test.ts, scrubbed): each must parse with Meta's schema and come
// back unchanged, split into exactly the events its meta lists, and be accepted
// by a router when sent again with a fresh signature. With no fixtures this
// passes without checking anything; the checks themselves are tried on
// in-memory recordings below.

const APP_SECRET = 'contract-test-secret';
const VERIFY_TOKEN = 'contract-test-token';

/** The part of a router a replay needs. */
type Target = Pick<WebhookRouter, 'handle'>;

/** `json` with every non-ASCII character written as a lowercase `\uXXXX` escape. */
function escapeNonAscii(json: string): string {
  return json.replace(
    /[\u0080-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** The bytes a replay sends: the body as JSON, escaped the way the recording says it was. */
function replayBytes(recording: RecordedWebhook): Uint8Array {
  const json = JSON.stringify(recording.body);
  return new TextEncoder().encode(
    recording.meta.nonAsciiEscaped === true ? escapeNonAscii(json) : json,
  );
}

/** What is wrong with one recording, as sentences that name the problem and never the content. */
async function problemsWith(recording: RecordedWebhook, target: Target): Promise<string[]> {
  const problems: string[] = [];

  const parsed = WebhookPayloadSchema.safeParse(recording.body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    problems.push(
      `the body does not parse: ${first?.path.join('.') ?? ''} ${first?.message ?? ''}`,
    );
  } else if (!isDeepStrictEqual(parsed.data, recording.body)) {
    problems.push('the body changes when it is parsed');
  }

  const { events, issues } = toWebhookEvents(recording.body);
  if (issues.length > 0) {
    problems.push(
      `items could not be read: ${issues.map((issue) => issue.path.join('.')).join(', ')}`,
    );
  }
  const names: ReadonlyArray<WebhookEventName> = events.map((event) => event.name);
  if (recording.meta.events === undefined) {
    problems.push('meta.events is missing');
  } else if (!isDeepStrictEqual(names, [...recording.meta.events])) {
    problems.push(`the body splits into ${names.join(', ')}, not meta.events`);
  }

  const rawBody = replayBytes(recording);
  const response = await target.handle({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': computeSignature(rawBody, APP_SECRET),
    },
    rawBody,
  });
  if (response.status !== 200) problems.push(`a router answered ${response.status}, not 200`);

  return problems;
}

/** A router stand-in that answers `status` and keeps what it was sent. */
function fakeTarget(status = 200) {
  const requests: Array<{ rawBody: Uint8Array | undefined; signature: unknown }> = [];
  const target: Target = {
    handle: async (request) => {
      const headers = request.headers as Record<string, string>;
      requests.push({ rawBody: request.rawBody, signature: headers['x-hub-signature-256'] });
      return { status, headers: {}, body: '' };
    },
  };
  return { target, requests };
}

const WABA = '200000000000001';
const METADATA = { display_phone_number: '15550000000', phone_number_id: '100000000000001' };

/** An in-memory recording: a text and a status, with the events a recorder would list. */
function recording(
  overrides: Partial<RecordedWebhook['meta']> = {},
  text = 'Hello',
): RecordedWebhook {
  return {
    meta: {
      recordedOn: '2026-10-01',
      receivedAt: '2026-10-01T12:00:00.000Z',
      events: ['message.text', 'status.sent'],
      ...overrides,
    },
    body: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: WABA,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: METADATA,
                contacts: [{ profile: { name: 'Test User' }, wa_id: '15550001111' }],
                messages: [
                  {
                    from: '15550001111',
                    id: 'wamid.scrubbed1',
                    timestamp: '1790000000',
                    type: 'text',
                    text: { body: text },
                  },
                ],
                statuses: [
                  {
                    id: 'wamid.scrubbed2',
                    status: 'sent',
                    timestamp: '1790000001',
                    recipient_id: '15550001111',
                  },
                ],
              },
            },
          ],
        },
      ],
    },
  };
}

describe('recorded webhooks', () => {
  it('parse, split into their listed events and are accepted by a router', async () => {
    const fixtures = loadFixtures();
    if (fixtures.length === 0) return;
    const router = new WebhookRouter({
      appSecret: APP_SECRET,
      verifyToken: VERIFY_TOKEN,
      dedupe: false,
      onError: () => {},
    });
    const problems: string[] = [];
    for (const fixture of fixtures) {
      for (const problem of await problemsWith(fixture, router)) {
        problems.push(`${fixture.file}: ${problem}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('the checks on a recorded webhook', () => {
  it('find nothing wrong with a recording that matches its meta', async () => {
    const { target, requests } = fakeTarget();
    expect(await problemsWith(recording(), target)).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it('send the body signed over the exact bytes they deliver', async () => {
    const { target, requests } = fakeTarget();
    await problemsWith(recording(), target);
    const [request] = requests;
    expect(request?.rawBody).toBeDefined();
    expect(request?.signature).toBe(computeSignature(request?.rawBody as Uint8Array, APP_SECRET));
  });

  it('send non-ASCII text as escapes when the recording was escaped, and as UTF-8 when it was not', async () => {
    const escaped = fakeTarget();
    await problemsWith(recording({ nonAsciiEscaped: true }, 'café 😀'), escaped.target);
    const escapedBytes = escaped.requests[0]?.rawBody as Uint8Array;
    expect(Math.max(...escapedBytes)).toBeLessThanOrEqual(0x7f);
    expect(new TextDecoder().decode(escapedBytes)).toContain('caf\\u00e9 \\ud83d\\ude00');

    const raw = fakeTarget();
    await problemsWith(recording({ nonAsciiEscaped: false }, 'café 😀'), raw.target);
    const rawBytes = raw.requests[0]?.rawBody as Uint8Array;
    expect(new TextDecoder().decode(rawBytes)).toContain('café 😀');
  });

  it('fail when meta.events lists other events than the body splits into', async () => {
    const problems = await problemsWith(
      recording({ events: ['message.text'] }),
      fakeTarget().target,
    );
    expect(problems).toEqual(['the body splits into message.text, status.sent, not meta.events']);
  });

  it('fail when the events are listed in another order', async () => {
    const problems = await problemsWith(
      recording({ events: ['status.sent', 'message.text'] }),
      fakeTarget().target,
    );
    expect(problems).toHaveLength(1);
  });

  it('fail when meta.events is missing', async () => {
    const problems = await problemsWith(recording({ events: undefined }), fakeTarget().target);
    expect(problems).toEqual(['meta.events is missing']);
  });

  it('fail when an item does not parse, and name its path', async () => {
    const broken = recording();
    const change = broken.body.entry[0]?.changes[0] as { value: { messages: unknown[] } };
    change.value.messages = [
      { from: '15550001111', id: 'wamid.scrubbed1', timestamp: '1', type: 'text' },
    ];
    const problems = await problemsWith(broken, fakeTarget().target);
    expect(problems.some((problem) => problem.startsWith('the body does not parse:'))).toBe(true);
    expect(
      problems.some((problem) => problem.includes('entry.0.changes.0.value.messages.0.text')),
    ).toBe(true);
  });

  it('fail when a router does not answer 200', async () => {
    const problems = await problemsWith(recording(), fakeTarget(401).target);
    expect(problems).toEqual(['a router answered 401, not 200']);
  });

  it('never put the recorded text in a problem', async () => {
    const problems = await problemsWith(
      recording({ events: [] }, 'private words'),
      fakeTarget(500).target,
    );
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join('\n')).not.toContain('private words');
  });
});
