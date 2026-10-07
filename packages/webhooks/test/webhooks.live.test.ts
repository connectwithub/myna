import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudApiClient, WebhookPayloadSchema } from '@mynakit/cloud-api';
import { startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WEBHOOK_DEFAULTS } from '../src/defaults.js';
import { toWebhookEvents } from '../src/index.js';
import { computeSignature, constantTimeEqual, verifySignature } from '../src/signature.js';
import { parseRecordedWebhook } from '../src/simulator/recorded.js';
import type { RecordedWebhook } from '../src/simulator/types.js';
import { FIXTURES_DIR, liveVariables, writeFixture } from './support/fixtures.js';
import { readLiveEnv } from './support/live-env.js';
import { PLACEHOLDERS, type ScrubSecrets, scrub } from './support/scrub.js';

// The recorder: a local server that captures the webhooks Meta sends to your own
// test app, scrubs them and writes them to test/fixtures/recorded/ as recorded
// webhooks for the contract tests. It runs only when you start it, through
// `pnpm test:live`, with the variables listed in ./support/live-env.ts:
//
//   MYNA_LIVE=1 MYNA_RECORD=1 MYNA_LIVE_APP_SECRET=... MYNA_LIVE_VERIFY_TOKEN=... \
//     pnpm test:live webhooks.live
//
// Expose MYNA_RECORD_PORT (default 8787) through a tunnel, and for the length of
// the run (MYNA_RECORD_SECONDS, default 300) point your test app's webhook
// callback URL and verify token at it; put them back afterwards. Send your test
// number a text. With MYNA_LIVE_ACCESS_TOKEN and MYNA_LIVE_PHONE_NUMBER_ID set,
// the recorder answers the first text once, so the run also records the
// statuses of that reply (sent, delivered, and read once you open the chat).
//
// Only requests with a valid signature are recorded. Nothing is logged but file
// names and event names. The tests under "offline" run on every `pnpm test`,
// against a temporary directory and a made-up secret.

const live = readLiveEnv();

/** Settings of one recorder. */
interface RecorderOptions {
  /** The app secret that signatures are checked with. */
  readonly appSecret: string;
  /** The verify token the handshake expects. */
  readonly verifyToken: string;
  /** The folder holding `recorded/`. Defaults to the package's fixtures folder. */
  readonly directory?: string | undefined;
  /** Private values to scrub besides the ones the scrubber finds by key. */
  readonly scrub?: ScrubSecrets | undefined;
  /** Values no file may hold: a recording that still has one is refused. */
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  /** The clock. Defaults to the system clock. */
  readonly now?: (() => Date) | undefined;
  /** Answers the sender of the first inbound text, once. */
  readonly reply?: ((to: string) => Promise<unknown>) | undefined;
  /** Told the name of each file written. Defaults to saying nothing. */
  readonly log?: ((line: string) => void) | undefined;
}

/** What the recorder does with requests, apart from the network. */
interface Recorder {
  /** Files written, relative to the folder, in order. */
  readonly written: string[];
  /** Why recordings were refused: names of what they held, never the values. */
  readonly refused: string[];
  /** The answer to a verification request. */
  handshake(query: URLSearchParams): { status: number; body: string };
  /** Check a POST and record it; resolves with the status to answer. */
  receive(rawBody: Uint8Array, signature: string | undefined): Promise<number>;
  /** Resolves when every reply that was started has settled. */
  idle(): Promise<void>;
}

const MAX_CHALLENGE = 256;

/** What the recorder says to the first person who texts the test number. */
const REPLY_TEXT = 'Myna recorder: message received.';

/** A reply that sends `REPLY_TEXT` through cloud-api, so Meta sends statuses for it. */
function replyVia(wa: CloudApiClient): (to: string) => Promise<unknown> {
  return (to) => wa.messages.sendText({ to, body: REPLY_TEXT });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether the bytes write non-ASCII characters as `\uXXXX` escapes: `true` when
 * they do and no byte is above 0x7F, `false` when a byte is, and `undefined`
 * for a body with no non-ASCII character to tell from.
 */
function escapingOf(rawBody: Uint8Array): boolean | undefined {
  if (rawBody.some((byte) => byte > 0x7f)) return false;
  const text = new TextDecoder().decode(rawBody);
  return /\\u(?!00[0-7][0-9a-f])[0-9a-f]{4}/i.test(text) ? true : undefined;
}

/** A file name part from the events of a recording: up to three names, then `more`. */
function labelOf(names: ReadonlyArray<string>): string {
  const unique = [...new Set(names)];
  if (unique.length === 0) return 'no-events';
  return unique.length > 3 ? `${unique.slice(0, 3).join('+')}+more` : unique.join('+');
}

/** The recorder's behaviour, without a server: handshake, verification, scrubbing, writing, replying. */
function createRecorder(options: RecorderOptions): Recorder {
  const directory = options.directory ?? FIXTURES_DIR;
  const now = options.now ?? (() => new Date());
  const written: string[] = [];
  const refused: string[] = [];
  const pending = new Set<Promise<unknown>>();
  let replied = false;

  /**
   * The next `recorded/<day>-<sequence>-<events>.json`. The sequence goes on from
   * the highest one already on disk for that day, so file names sort in the order
   * received and an earlier run's files are never overwritten.
   */
  function nextFile(day: string, names: ReadonlyArray<string>): string {
    const folder = join(directory, 'recorded');
    const taken = existsSync(folder) ? readdirSync(folder) : [];
    const highest = taken.reduce((top, file) => {
      const match = new RegExp(`^${day}-(\\d+)-`).exec(file);
      return match === null ? top : Math.max(top, Number(match[1]));
    }, 0);
    return `recorded/${day}-${String(highest + 1).padStart(4, '0')}-${labelOf(names)}.json`;
  }

  /** Answer the sender of the first inbound text, once; a failed reply is only counted. */
  function replyToFirstText(body: unknown): void {
    if (replied || options.reply === undefined) return;
    const text = toWebhookEvents(body).events.find((event) => event.name === 'message.text');
    // A sender whose phone number Meta leaves out cannot be answered by number.
    if (text?.name !== 'message.text' || text.from === undefined) return;
    replied = true;
    const answer = options.reply(text.from).catch(() => {
      refused.push('the reply could not be sent');
    });
    pending.add(answer);
    void answer.finally(() => pending.delete(answer));
  }

  function record(rawBody: Uint8Array, body: Readonly<Record<string, unknown>>): void {
    const received = now();
    const cleaned = scrub(body, options.scrub);
    const names = toWebhookEvents(cleaned).events.map((event) => event.name);
    const escaped = escapingOf(rawBody);
    const recording: RecordedWebhook = {
      meta: {
        recordedOn: received.toISOString().slice(0, 10),
        receivedAt: received.toISOString(),
        events: names,
        ...(escaped === undefined ? {} : { nonAsciiEscaped: escaped }),
      },
      body: cleaned as RecordedWebhook['body'],
    };
    const file = nextFile(recording.meta.recordedOn, names);
    try {
      writeFixture(file, recording, options.secrets ?? {}, directory);
    } catch (error) {
      refused.push(error instanceof Error ? error.message : 'a recording was refused');
      return;
    }
    written.push(file);
    options.log?.(`recorded ${file}`);
  }

  return {
    written,
    refused,
    handshake(query) {
      const challenge = query.get('hub.challenge');
      if (
        query.get('hub.mode') !== 'subscribe' ||
        !constantTimeEqual(query.get('hub.verify_token') ?? '', options.verifyToken)
      ) {
        return { status: 403, body: '' };
      }
      if (challenge === null || challenge === '' || challenge.length > MAX_CHALLENGE) {
        return { status: 400, body: '' };
      }
      return { status: 200, body: challenge };
    },
    async receive(rawBody, signature) {
      if (rawBody.length > WEBHOOK_DEFAULTS.maxBodyBytes) return 413;
      if (!verifySignature(rawBody, signature, options.appSecret).ok) return 401;
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody));
      } catch {
        return 200;
      }
      if (!isRecord(body) || !Array.isArray(body.entry)) return 200;
      replyToFirstText(body);
      record(rawBody, body);
      return 200;
    },
    async idle() {
      await Promise.all([...pending]);
    },
  };
}

/** A recorder that is listening. */
interface Listening {
  /** The address it is bound to; always `127.0.0.1`. */
  readonly address: string;
  /** The port it is bound to. */
  readonly port: number;
  /** Stop listening and wait for replies in flight. Safe to call twice. */
  stop(): Promise<void>;
  /** Resolves once it has stopped, whether by `stop()` or because the time ran out. */
  readonly done: Promise<void>;
}

/** The body of a request, or `undefined` when it is longer than `cap` (the excess is read and dropped). */
async function readBody(request: IncomingMessage, cap: number): Promise<Uint8Array | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= cap) chunks.push(chunk);
  }
  return size > cap ? undefined : Buffer.concat(chunks);
}

function answer(response: ServerResponse, status: number, body = '', type = 'text/plain'): void {
  response.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff' });
  response.end(body);
}

async function serve(recorder: Recorder, request: IncomingMessage, response: ServerResponse) {
  try {
    if (request.method === 'GET') {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const { status, body } = recorder.handshake(url.searchParams);
      answer(response, status, body);
    } else if (request.method === 'POST') {
      const body = await readBody(request, WEBHOOK_DEFAULTS.maxBodyBytes);
      const header = request.headers['x-hub-signature-256'];
      const status =
        body === undefined
          ? 413
          : await recorder.receive(body, typeof header === 'string' ? header : undefined);
      answer(response, status);
    } else {
      response.setHeader('allow', 'GET, POST');
      answer(response, 405);
    }
  } catch {
    answer(response, 500);
  }
}

/** Bind a recorder to 127.0.0.1 on `port` (0 for any free port) for `seconds`. */
async function listen(recorder: Recorder, port: number, seconds: number): Promise<Listening> {
  const server = createServer((request, response) => {
    void serve(recorder, request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const { address, port: bound } = server.address() as AddressInfo;
  let stopping: Promise<void> | undefined;
  const timer = setTimeout(() => void stop(), seconds * 1000);
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      clearTimeout(timer);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await recorder.idle();
    })();
    return stopping;
  };
  const done = new Promise<void>((resolve) => server.once('close', () => resolve()));
  return { address, port: bound, stop, done };
}

// ---------------------------------------------------------------------------
// The live run
// ---------------------------------------------------------------------------

describe.skipIf(!live.record)('recorder: live', () => {
  it(
    'records the webhooks Meta sends to your test app until the time is up',
    async () => {
      const reply = live.reply
        ? replyVia(
            new CloudApiClient({
              accessToken: live.accessToken,
              phoneNumberId: live.phoneNumberId,
            }),
          )
        : undefined;
      const recorder = createRecorder({
        appSecret: live.appSecret,
        verifyToken: live.verifyToken,
        log: (line) => console.info(line),
        scrub: { accessToken: live.accessToken, phoneNumberId: live.phoneNumberId },
        secrets: liveVariables(),
        reply,
      });
      const listening = await listen(recorder, live.port, live.seconds);
      console.info(
        `recording on ${listening.address}:${listening.port} for ${live.seconds} seconds`,
      );
      await listening.done;
      await recorder.idle();
      console.info(
        `recorded ${recorder.written.length} webhook(s), refused ${recorder.refused.length}`,
      );
      expect(recorder.written.length).toBeGreaterThan(0);
    },
    (live.seconds + 30) * 1000,
  );
});

// ---------------------------------------------------------------------------
// Offline: the same code against a temporary folder and a made-up secret
// ---------------------------------------------------------------------------

const APP_SECRET = 'offline-recorder-secret';
const VERIFY_TOKEN = 'offline-recorder-token';
const CLOCK = new Date('2026-10-01T12:00:00.000Z');

/** A webhook with private values in it: a real-looking number, name, ids and text. */
function privateText(text = 'Call me on +15551234567') {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '104251234567890',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15557654321', phone_number_id: '109876543210123' },
              contacts: [{ profile: { name: 'Real Person' }, wa_id: '15551234567' }],
              messages: [
                {
                  from: '15551234567',
                  id: 'wamid.HBgLMTU1NTEyMzQ1NjcVAgASGBQzQTAx',
                  timestamp: '1790000000',
                  type: 'text',
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function privateStatus(extra: Record<string, unknown> = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '104251234567890',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15557654321', phone_number_id: '109876543210123' },
              statuses: [
                {
                  id: 'wamid.HBgLMTU1NTEyMzQ1NjcVAgARGBI4NzY1',
                  status: 'sent',
                  timestamp: '1790000001',
                  recipient_id: '15551234567',
                  ...extra,
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

const PRIVATE_VALUES = [
  '15551234567',
  '15557654321',
  '104251234567890',
  '109876543210123',
  'Real Person',
  'HBgLMTU1NTEyMzQ1NjcVAgASGBQzQTAx',
];

/** The bytes of a body, and a signature over them. */
function signed(body: unknown, secret = APP_SECRET) {
  const bytes = new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));
  return { bytes, signature: computeSignature(bytes, secret) };
}

/** Every file below `directory`, as sorted relative paths. */
function filesIn(directory: string): string[] {
  return existsSync(directory)
    ? readdirSync(directory, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.json'))
        .sort()
    : [];
}

let directory: string;
const listeners: Listening[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'myna-recorder-'));
});

afterEach(async () => {
  await Promise.all(listeners.splice(0).map((listening) => listening.stop()));
  rmSync(directory, { recursive: true, force: true });
});

function recorderFor(options: Partial<RecorderOptions> = {}): Recorder {
  return createRecorder({
    appSecret: APP_SECRET,
    verifyToken: VERIFY_TOKEN,
    directory,
    now: () => CLOCK,
    ...options,
  });
}

describe('recorder: the handshake (offline)', () => {
  const query = (fields: Record<string, string>) => new URLSearchParams(fields);

  it('echoes the challenge when the mode and the token match', () => {
    const answered = recorderFor().handshake(
      query({
        'hub.mode': 'subscribe',
        'hub.verify_token': VERIFY_TOKEN,
        'hub.challenge': '1158201444',
      }),
    );
    expect(answered).toEqual({ status: 200, body: '1158201444' });
  });

  it('refuses a wrong token, of the same length or another, and a wrong mode', () => {
    const recorder = recorderFor();
    const sameLength = 'x'.repeat(VERIFY_TOKEN.length);
    for (const token of [sameLength, 'short', '']) {
      const refused = recorder.handshake(
        query({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': '1' }),
      );
      expect(refused.status).toBe(403);
      expect(refused.body).toBe('');
    }
    const wrongMode = recorder.handshake(
      query({ 'hub.mode': 'unsubscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '1' }),
    );
    expect(wrongMode.status).toBe(403);
  });

  it('answers 400 for a challenge that is missing, empty or too long', () => {
    const recorder = recorderFor();
    const base = { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN };
    expect(recorder.handshake(query(base)).status).toBe(400);
    expect(recorder.handshake(query({ ...base, 'hub.challenge': '' })).status).toBe(400);
    expect(recorder.handshake(query({ ...base, 'hub.challenge': 'c'.repeat(257) })).status).toBe(
      400,
    );
    expect(recorder.handshake(query({ ...base, 'hub.challenge': 'c'.repeat(256) })).status).toBe(
      200,
    );
  });
});

describe('recorder: recording deliveries (offline)', () => {
  it('writes one scrubbed recorded webhook for a verified POST, under the folder it was given', async () => {
    const recorder = recorderFor();
    const { bytes, signature } = signed(privateText());
    expect(await recorder.receive(bytes, signature)).toBe(200);

    expect(recorder.written).toEqual(['recorded/2026-10-01-0001-message.text.json']);
    expect(filesIn(directory)).toEqual(['recorded/2026-10-01-0001-message.text.json']);

    const text = readFileSync(join(directory, recorder.written[0] as string), 'utf8');
    const recording = parseRecordedWebhook(JSON.parse(text), 'the recording');
    expect(recording.meta).toEqual({
      recordedOn: '2026-10-01',
      receivedAt: '2026-10-01T12:00:00.000Z',
      events: ['message.text'],
    });
    expect(WebhookPayloadSchema.safeParse(recording.body).success).toBe(true);
    const events = toWebhookEvents(recording.body);
    expect(events.issues).toEqual([]);
    expect(events.events.map((event) => event.name)).toEqual(recording.meta.events);
    for (const value of PRIVATE_VALUES) expect(text).not.toContain(value);
  });

  it('keeps the shape of the webhook while scrubbing it', async () => {
    const recorder = recorderFor();
    const { bytes, signature } = signed(
      privateStatus({ biz_opaque_callback_data: 'customer-8841' }),
    );
    await recorder.receive(bytes, signature);
    const text = readFileSync(join(directory, recorder.written[0] as string), 'utf8');
    const { body } = JSON.parse(text) as RecordedWebhook;
    expect(JSON.stringify(body)).not.toContain('customer-8841');
    expect(body.entry[0]?.changes[0]).toMatchObject({
      field: 'messages',
      value: { statuses: [{ status: 'sent', timestamp: '1790000001' }] },
    });
  });

  it('notes whether non-ASCII characters were escaped in the bytes received', async () => {
    const recorder = recorderFor();
    const escaped = signed(JSON.stringify(privateText('café')).replaceAll('é', '\\u00e9'));
    const raw = signed(JSON.stringify(privateText('café')));
    const plain = signed(privateText('cafe'));
    await recorder.receive(escaped.bytes, escaped.signature);
    await recorder.receive(raw.bytes, raw.signature);
    await recorder.receive(plain.bytes, plain.signature);
    const metas = recorder.written.map(
      (file) => (JSON.parse(readFileSync(join(directory, file), 'utf8')) as RecordedWebhook).meta,
    );
    expect(metas.map((meta) => meta.nonAsciiEscaped)).toEqual([true, false, undefined]);
  });

  it.each([
    ['no signature', undefined],
    ['a malformed signature', 'sha1=abc'],
    ['a signature made with another secret', computeSignature('x', 'other-secret')],
  ])('answers 401 and writes nothing for %s', async (_title, header) => {
    const recorder = recorderFor();
    const { bytes } = signed(privateText());
    expect(await recorder.receive(bytes, header)).toBe(401);
    expect(recorder.written).toEqual([]);
    expect(existsSync(join(directory, 'recorded'))).toBe(false);
  });

  it('answers 401 when the signature was made over different bytes', async () => {
    const recorder = recorderFor();
    const { signature } = signed(privateText());
    const { bytes } = signed(privateText('another text'));
    expect(await recorder.receive(bytes, signature)).toBe(401);
    expect(filesIn(directory)).toEqual([]);
  });

  it('answers 200 and writes nothing for a verified body that is not a webhook', async () => {
    const recorder = recorderFor();
    for (const body of ['not json', '{"entry":"x"}', '[]', '"text"']) {
      const { bytes, signature } = signed(body);
      expect(await recorder.receive(bytes, signature)).toBe(200);
    }
    expect(filesIn(directory)).toEqual([]);
  });

  it('answers 413 above the body cap and writes nothing', async () => {
    const recorder = recorderFor();
    const bytes = new Uint8Array(WEBHOOK_DEFAULTS.maxBodyBytes + 1);
    expect(await recorder.receive(bytes, computeSignature(bytes, APP_SECRET))).toBe(413);
    expect(filesIn(directory)).toEqual([]);
  });

  it('numbers files in the order received and never overwrites an earlier run', async () => {
    const first = recorderFor();
    for (const body of [privateText(), privateStatus(), privateText('again')]) {
      const { bytes, signature } = signed(body);
      await first.receive(bytes, signature);
    }
    expect(first.written).toEqual([
      'recorded/2026-10-01-0001-message.text.json',
      'recorded/2026-10-01-0002-status.sent.json',
      'recorded/2026-10-01-0003-message.text.json',
    ]);
    const second = recorderFor();
    const { bytes, signature } = signed(privateStatus());
    await second.receive(bytes, signature);
    expect(second.written).toEqual(['recorded/2026-10-01-0004-status.sent.json']);
    expect(filesIn(directory)).toHaveLength(4);
  });

  it('puts every event of a batch in the file name, up to three', async () => {
    const recorder = recorderFor();
    const batch = privateText();
    const value = batch.entry[0]?.changes[0]?.value as Record<string, unknown>;
    value.statuses = [
      { id: 'wamid.a', status: 'sent', timestamp: '1', recipient_id: '15551234567' },
      { id: 'wamid.b', status: 'delivered', timestamp: '1', recipient_id: '15551234567' },
      { id: 'wamid.c', status: 'read', timestamp: '1', recipient_id: '15551234567' },
    ];
    const { bytes, signature } = signed(batch);
    await recorder.receive(bytes, signature);
    expect(recorder.written).toEqual([
      'recorded/2026-10-01-0001-message.text+status.sent+status.delivered+more.json',
    ]);
  });

  it('refuses to write a recording that still holds a value it was told to keep out', async () => {
    const recorder = recorderFor({ secrets: { MARKER: 'marker-value-1234' } });
    const { bytes, signature } = signed(
      privateStatus({ pricing: { category: 'marker-value-1234' } }),
    );
    expect(await recorder.receive(bytes, signature)).toBe(200);
    expect(recorder.written).toEqual([]);
    expect(filesIn(directory)).toEqual([]);
    expect(recorder.refused).toHaveLength(1);
    expect(recorder.refused[0]).toContain('MARKER');
    expect(recorder.refused[0]).not.toContain('marker-value-1234');
  });

  it('scrubs the live values it was given, wherever they appear', async () => {
    const token = `EAA${'Synthetic0token1Value2'.repeat(2)}`;
    const recorder = recorderFor({
      scrub: { accessToken: token, phoneNumberId: '109876543210123' },
      secrets: { MYNA_LIVE_ACCESS_TOKEN: token, MYNA_LIVE_PHONE_NUMBER_ID: '109876543210123' },
    });
    const { bytes, signature } = signed(privateText(`my token is ${token}`));
    await recorder.receive(bytes, signature);
    expect(recorder.refused).toEqual([]);
    const text = readFileSync(join(directory, recorder.written[0] as string), 'utf8');
    expect(text).not.toContain(token);
    expect(text).not.toContain('109876543210123');
  });

  it('records a shared contact with its vCard replaced by one made of placeholders', async () => {
    const card = Buffer.from(
      [
        'BEGIN:VCARD',
        'VERSION:3.0',
        'N:Person;Shared;;;',
        'FN:Shared Person',
        'TEL;type=CELL;waid=447700900456:+44 7700 900456',
        'END:VCARD',
      ].join('\n'),
    ).toString('base64');
    const body = privateText();
    const message = body.entry[0]?.changes[0]?.value.messages[0] as Record<string, unknown>;
    Object.assign(message, {
      type: 'contacts',
      text: undefined,
      contacts: [
        {
          name: { formatted_name: 'Shared Person' },
          phones: [{ phone: '+44 7700 900456', wa_id: '447700900456' }],
          vcard: card,
          origin: 'contact_share',
        },
      ],
    });
    const recorder = recorderFor();
    const { bytes, signature } = signed(body);
    expect(await recorder.receive(bytes, signature)).toBe(200);
    expect(recorder.refused).toEqual([]);
    expect(recorder.written).toEqual(['recorded/2026-10-01-0001-message.contacts.json']);

    const text = readFileSync(join(directory, recorder.written[0] as string), 'utf8');
    for (const value of ['Shared', '7700', '447700900456', card, card.replace(/=+$/, '')]) {
      expect(text).not.toContain(value);
    }
    const saved = (JSON.parse(text) as RecordedWebhook).body as unknown as typeof body;
    const savedMessage = saved.entry[0]?.changes[0]?.value.messages[0] as unknown as
      | { contacts: Array<Record<string, unknown>> }
      | undefined;
    const kept = savedMessage?.contacts ?? [];
    expect(kept[0]?.origin).toBe('contact_share');
    // The sender's profile name and number come first, so the contact's are the second of each.
    const expected = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      `N:;${PLACEHOLDERS.name(2)};;;`,
      `FN:${PLACEHOLDERS.name(2)}`,
      `TEL;type=CELL:+${PLACEHOLDERS.phoneNumber(2)}`,
      'END:VCARD',
    ].join('\n');
    expect(kept[0]?.vcard).toBe(Buffer.from(expected, 'utf8').toString('base64'));
  });

  it('refuses a recording that still holds a live value hidden in base64', async () => {
    const hidden = Buffer.from('note for marker-value-1234, kept').toString('base64');
    const recorder = recorderFor({ secrets: { MARKER: 'marker-value-1234' } });
    const { bytes, signature } = signed(privateStatus({ pricing: { category: hidden } }));
    expect(await recorder.receive(bytes, signature)).toBe(200);
    expect(recorder.written).toEqual([]);
    expect(filesIn(directory)).toEqual([]);
    expect(recorder.refused).toHaveLength(1);
    expect(recorder.refused[0]).toContain('MARKER in base64');
    expect(recorder.refused[0]).not.toContain('marker-value-1234');
    expect(recorder.refused[0]).not.toContain(hidden);
  });

  it('answers the sender of the first inbound text once, and no one else', async () => {
    const replies: string[] = [];
    const recorder = recorderFor({
      reply: async (to) => {
        replies.push(to);
      },
    });
    for (const body of [privateStatus(), privateText(), privateText('second'), privateStatus()]) {
      const { bytes, signature } = signed(body);
      expect(await recorder.receive(bytes, signature)).toBe(200);
    }
    await recorder.idle();
    expect(replies).toEqual(['15551234567']);
    expect(recorder.written).toHaveLength(4);
  });

  it('sends its reply through cloud-api, to the sender of the first text', async () => {
    const graph = await startFakeGraphApi();
    try {
      const wa = new CloudApiClient({
        accessToken: graph.accessToken,
        phoneNumberId: graph.phoneNumberId,
        baseUrl: graph.baseUrl,
      });
      const recorder = recorderFor({ reply: replyVia(wa) });
      for (const body of [privateText(), privateText('second')]) {
        const { bytes, signature } = signed(body);
        await recorder.receive(bytes, signature);
      }
      await recorder.idle();
      expect(graph.accepted).toHaveLength(1);
      const sent: unknown = graph.accepted[0]?.payload;
      expect(sent).toMatchObject({ type: 'text', text: { body: REPLY_TEXT } });
      expect(String((sent as { to: unknown }).to).replace(/^\+/, '')).toBe('15551234567');
      expect(recorder.refused).toEqual([]);
    } finally {
      await graph.close();
    }
  });

  it('does not answer a text with a bad signature', async () => {
    const replies: string[] = [];
    const recorder = recorderFor({
      reply: async (to) => {
        replies.push(to);
      },
    });
    const { bytes } = signed(privateText());
    await recorder.receive(bytes, computeSignature(bytes, 'other-secret'));
    await recorder.idle();
    expect(replies).toEqual([]);
  });

  it('keeps recording when the reply fails', async () => {
    const recorder = recorderFor({
      reply: async () => {
        throw new Error('token is bad');
      },
    });
    const text = signed(privateText());
    const status = signed(privateStatus());
    expect(await recorder.receive(text.bytes, text.signature)).toBe(200);
    expect(await recorder.receive(status.bytes, status.signature)).toBe(200);
    await recorder.idle();
    expect(recorder.written).toHaveLength(2);
    expect(recorder.refused).toEqual(['the reply could not be sent']);
  });
});

describe('recorder: listening (offline)', () => {
  async function start(seconds = 30, options: Partial<RecorderOptions> = {}) {
    const recorder = recorderFor(options);
    const listening = await listen(recorder, 0, seconds);
    listeners.push(listening);
    return { recorder, listening, url: `http://${listening.address}:${listening.port}/` };
  }

  it('binds to 127.0.0.1 only', async () => {
    const { listening } = await start();
    expect(listening.address).toBe('127.0.0.1');
  });

  it('answers the handshake over HTTP', async () => {
    const { url } = await start();
    const query = `?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1158201444`;
    const answered = await fetch(url + query);
    expect(answered.status).toBe(200);
    expect(answered.headers.get('content-type')).toBe('text/plain');
    expect(await answered.text()).toBe('1158201444');
    const refused = await fetch(`${url}?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`);
    expect(refused.status).toBe(403);
  });

  it('records a signed POST and refuses an unsigned or wrongly signed one', async () => {
    const { recorder, url } = await start();
    const { bytes, signature } = signed(privateText());
    const headers = { 'content-type': 'application/json' };

    const ok = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'x-hub-signature-256': signature },
      body: bytes,
    });
    const unsigned = await fetch(url, { method: 'POST', headers, body: bytes });
    const wrong = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'x-hub-signature-256': computeSignature(bytes, 'other-secret') },
      body: bytes,
    });
    expect([ok.status, unsigned.status, wrong.status]).toEqual([200, 401, 401]);
    expect(recorder.written).toEqual(['recorded/2026-10-01-0001-message.text.json']);
    expect(filesIn(directory)).toHaveLength(1);
  });

  it('answers 405 with the methods it takes for anything else', async () => {
    const { url } = await start();
    const answered = await fetch(url, { method: 'PUT' });
    expect(answered.status).toBe(405);
    expect(answered.headers.get('allow')).toBe('GET, POST');
  });

  it('answers 413 to a body over the cap without recording it', async () => {
    const { recorder, url } = await start();
    const bytes = new Uint8Array(WEBHOOK_DEFAULTS.maxBodyBytes + 1);
    const answered = await fetch(url, {
      method: 'POST',
      headers: { 'x-hub-signature-256': computeSignature(bytes, APP_SECRET) },
      body: bytes,
    });
    expect(answered.status).toBe(413);
    expect(recorder.written).toEqual([]);
  });

  it('stops by itself when the time is up', async () => {
    const { listening, url } = await start(0.2);
    expect((await fetch(`${url}?hub.mode=subscribe`)).status).toBe(403);
    await listening.done;
    await expect(fetch(`${url}?hub.mode=subscribe`)).rejects.toThrow();
  });

  it('stops when asked, and again without harm', async () => {
    const { listening, url } = await start();
    await listening.stop();
    await listening.stop();
    await listening.done;
    await expect(fetch(url)).rejects.toThrow();
  });

  it('writes only under the folder it was given', async () => {
    // The package's own recordings may exist; what matters is that they are not touched.
    const own = join(FIXTURES_DIR, 'recorded');
    const listOwn = () => (existsSync(own) ? readdirSync(own).sort() : []);
    const before = listOwn();
    const { url } = await start();
    const { bytes, signature } = signed(privateText());
    await fetch(url, {
      method: 'POST',
      headers: { 'x-hub-signature-256': signature },
      body: bytes,
    });
    expect(filesIn(directory)).toHaveLength(1);
    expect(listOwn()).toEqual(before);
  });
});

describe('recorder: the live settings (offline)', () => {
  it('stay off unless every variable is set', () => {
    expect(readLiveEnv({}).record).toBe(false);
    expect(readLiveEnv({ MYNA_LIVE: '1', MYNA_RECORD: '1' }).record).toBe(false);
    expect(
      readLiveEnv({
        MYNA_LIVE: '1',
        MYNA_RECORD: '1',
        MYNA_LIVE_APP_SECRET: 'a',
        MYNA_LIVE_VERIFY_TOKEN: 'b',
      }).record,
    ).toBe(true);
  });
});
