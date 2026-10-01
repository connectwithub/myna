import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebhookPayload } from '@mynakit/cloud-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toWebhookEvents } from '../src/events/split.js';
import type { WebhookEventName } from '../src/events/types.js';
import type { WebhookRouter } from '../src/router/router.js';
import type { WebhookRequest, WebhookResponse } from '../src/router/types.js';
import { computeSignature, verifySignature } from '../src/signature.js';
import { loadRecordedFiles, loadRecordedWebhooks } from '../src/simulator/replay.js';
import { WebhookSimulator } from '../src/simulator/simulator.js';
import type { RecordedWebhook } from '../src/simulator/types.js';

const SECRET = 'replay-test-secret';
const NOW = new Date('2026-10-01T12:00:00.000Z');

/** Stands in for a router using the simulator's secret, recording what reached it and when. */
function standInRouter() {
  const deliveries: Array<{ at: number; names: WebhookEventName[]; body: Uint8Array }> = [];
  const router = {
    async handle(request: WebhookRequest): Promise<WebhookResponse> {
      const body = request.rawBody ?? new Uint8Array();
      const headers = request.headers as Record<string, string>;
      if (!verifySignature(body, headers['x-hub-signature-256'], SECRET).ok) {
        return { status: 401, headers: {}, body: '' };
      }
      const { events } = toWebhookEvents(JSON.parse(new TextDecoder().decode(body)));
      deliveries.push({ at: Date.now(), names: events.map((event) => event.name), body });
      return { status: 200, headers: {}, body: '' };
    },
  };
  return { router: router as unknown as WebhookRouter, deliveries };
}

/** A recording of `body`, received at `receivedAt`, signed by nobody this test knows. */
function recording(
  body: WebhookPayload,
  meta: Partial<RecordedWebhook['meta']> = {},
): RecordedWebhook {
  return { meta: { recordedOn: '2026-09-30', ...meta }, body };
}

describe('replay from files', () => {
  let dir: string;
  const source = new WebhookSimulator({ appSecret: 'the-original-secret', now: () => NOW });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'myna-replay-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(file: string, value: unknown): Promise<void> {
    await mkdir(join(dir, file, '..'), { recursive: true });
    await writeFile(join(dir, file), JSON.stringify(value));
  }

  it('replays a directory in file name order, re-signed with the simulator secret', async () => {
    // Written in a different order from their names, one of them in a folder.
    await write('b/02-status.json', recording(source.build('status.delivered')));
    await write('03-template.json', recording(source.build('template.status')));
    await write('01-text.json', recording(source.build('message.text')));
    await writeFile(join(dir, 'notes.txt'), 'not a recording');

    const sim = new WebhookSimulator({ appSecret: SECRET });
    const target = standInRouter();
    const results = await sim.replay(target.router, dir);

    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    expect(target.deliveries.map((delivery) => delivery.names)).toEqual([
      ['message.text'],
      ['template.status'],
      ['status.delivered'],
    ]);
  });

  it('loads one file, or every .json file below a directory sorted by path', async () => {
    await write('z.json', recording(source.build('status.read')));
    await write('a/y.json', recording(source.build('status.sent')));
    await write('a.json', recording(source.build('message.text')));

    const all = await loadRecordedFiles(dir);
    expect(all.map(({ file }) => file.slice(dir.length + 1).replaceAll('\\', '/'))).toEqual([
      'a.json',
      'a/y.json',
      'z.json',
    ]);
    const one = await loadRecordedWebhooks(join(dir, 'z.json'));
    expect(one).toHaveLength(1);
    expect(toWebhookEvents(one[0]?.body).events.map((event) => event.name)).toEqual([
      'status.read',
    ]);
  });

  it('names a file that fails the format check, before delivering anything', async () => {
    await write('01-good.json', recording(source.build('message.text')));
    await write('02-bad.json', { meta: {}, body: source.build('message.text') });
    const sim = new WebhookSimulator({ appSecret: SECRET });
    const target = standInRouter();

    await expect(sim.replay(target.router, dir)).rejects.toThrow(/02-bad\.json.*meta\.recordedOn/);
    expect(target.deliveries).toHaveLength(0);
  });

  it('names a file that is not JSON, and a path that does not exist', async () => {
    await writeFile(join(dir, 'broken.json'), '{ not json');
    await expect(loadRecordedWebhooks(dir)).rejects.toThrow(/broken\.json/);
    await expect(loadRecordedWebhooks(join(dir, 'missing'))).rejects.toThrow(/missing/);
  });

  it('gives nothing for a directory without recordings', async () => {
    expect(await loadRecordedWebhooks(dir)).toEqual([]);
  });
});

describe('replay of recordings', () => {
  const source = new WebhookSimulator({ appSecret: 'the-original-secret', now: () => NOW });
  const recordings = [
    recording(source.build('message.text'), { receivedAt: '2026-09-30T10:00:00.000Z' }),
    recording(source.build('status.sent'), { receivedAt: '2026-09-30T10:00:00.100Z' }),
    recording(source.build('status.delivered'), { receivedAt: '2026-09-30T10:00:00.400Z' }),
  ];

  afterEach(() => {
    vi.useRealTimers();
  });

  /** When each delivery reached the router, in milliseconds after the replay started. */
  async function timesOf(options: Parameters<WebhookSimulator['replay']>[2]): Promise<number[]> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sim = new WebhookSimulator({ appSecret: SECRET });
    const target = standInRouter();
    const start = Date.now();
    const replay = sim.replay(target.router, recordings, options);
    await vi.runAllTimersAsync();
    const results = await replay;
    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    return target.deliveries.map((delivery) => delivery.at - start);
  }

  it('delivers back to back by default', async () => {
    expect(await timesOf({})).toEqual([0, 0, 0]);
    expect(await timesOf({ timing: 'none' })).toEqual([0, 0, 0]);
  });

  it('keeps the recorded gaps with timing: recorded', async () => {
    expect(await timesOf({ timing: 'recorded' })).toEqual([0, 100, 400]);
  });

  it('divides the gaps by speed', async () => {
    expect(await timesOf({ timing: 'recorded', speed: 2 })).toEqual([0, 50, 200]);
  });

  it('caps each gap at maxDelayMs', async () => {
    expect(await timesOf({ timing: 'recorded', maxDelayMs: 150 })).toEqual([0, 100, 250]);
  });

  it('goes at once when a recording has no receivedAt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sim = new WebhookSimulator({ appSecret: SECRET });
    const target = standInRouter();
    const start = Date.now();
    const replay = sim.replay(
      target.router,
      [recordings[0], recording(source.build('status.read')), recordings[2]] as RecordedWebhook[],
      { timing: 'recorded' },
    );
    await vi.runAllTimersAsync();
    await replay;
    expect(target.deliveries.map((delivery) => delivery.at - start)).toEqual([0, 0, 0]);
  });

  it('refuses options out of range', async () => {
    const sim = new WebhookSimulator({ appSecret: SECRET });
    const { router } = standInRouter();
    await expect(sim.replay(router, recordings, { speed: 0 })).rejects.toThrow(/speed/);
    await expect(sim.replay(router, recordings, { maxDelayMs: -1 })).rejects.toThrow(/maxDelayMs/);
    await expect(sim.replay(router, recordings, { timing: 'later' as 'none' })).rejects.toThrow(
      /timing/,
    );
  });

  it('checks every recording before delivering the first', async () => {
    const sim = new WebhookSimulator({ appSecret: SECRET });
    const target = standInRouter();
    const bad = { meta: { recordedOn: 'yesterday' }, body: source.build('status.read') };
    await expect(
      sim.replay(target.router, [recordings[0], bad] as RecordedWebhook[]),
    ).rejects.toThrow(/Recording 1.*recordedOn/);
    expect(target.deliveries).toHaveLength(0);
  });

  it('re-encodes a body the way it was recorded', async () => {
    const body = source.build('message.text', { body: 'Café' });
    const sim = new WebhookSimulator({ appSecret: SECRET });
    const target = standInRouter();
    await sim.replay(target.router, [
      recording(body, { nonAsciiEscaped: false }),
      recording(body, { nonAsciiEscaped: true }),
      recording(body),
    ]);
    const [raw, escaped, byDefault] = target.deliveries.map((delivery) => delivery.body);
    expect(raw?.some((byte) => byte > 0x7f)).toBe(true);
    expect(escaped?.every((byte) => byte <= 0x7f)).toBe(true);
    expect(byDefault?.every((byte) => byte <= 0x7f)).toBe(true);
  });

  it('answers with the payload delivered and a signature from the simulator secret', async () => {
    const sim = new WebhookSimulator({ appSecret: SECRET });
    const requests: WebhookRequest[] = [];
    const router = {
      handle: async (request: WebhookRequest) => {
        requests.push(request);
        return { status: 204, headers: {}, body: '' };
      },
    } as unknown as WebhookRouter;
    const [result] = await sim.replay(router, [recordings[0] as RecordedWebhook]);
    expect(result).toEqual({ status: 204, body: '', payload: recordings[0]?.body });
    const [request] = requests;
    if (request === undefined) throw new Error('nothing was delivered');
    expect((request.headers as Record<string, string>)['x-hub-signature-256']).toBe(
      computeSignature(request.rawBody ?? new Uint8Array(), SECRET),
    );
  });
});
