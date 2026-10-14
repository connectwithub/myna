import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebhookPayloadSchema } from '@mynakit/cloud-api';
import type { AcceptedMessage } from '@mynakit/cloud-api/testing';
import { toWebhookEvents, WEBHOOK_EVENT_NAMES, type WebhookEvent } from '@mynakit/webhooks';
import { type RecordedWebhook, WebhookSimulator } from '@mynakit/webhooks/simulator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MYNA_MCP_DEFAULTS } from '../src/defaults.js';
import { HINTS } from '../src/registry.js';
import {
  BUILD_INPUT_FIELDS,
  checkBuildInput,
  itemIdOf,
  planFor,
  replayWaits,
  SimulatedEventInputSchema,
  simulatorTools,
  targetUrl,
} from '../src/tools/simulator.js';
import {
  type CallOutcome,
  type Harness,
  type HarnessOptions,
  startHarness,
} from './support/harness.js';
import { APP_SECRET_CANARY, expectNoSecrets } from './support/secrets.js';
import { startWebhookTarget, type WebhookTarget } from './support/webhook-target.js';

const SECRET = APP_SECRET_CANARY;
const ALICE = '15550001111';
const BOB = '15550002222';

let harness: Harness | undefined;
let target: WebhookTarget | undefined;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await harness?.close();
  await target?.close();
  harness = undefined;
  target = undefined;
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A webhook target on the shared secret, and a dry-run server aimed at it. */
async function setUp(options: HarnessOptions = {}): Promise<{ h: Harness; t: WebhookTarget }> {
  target = await startWebhookTarget({ appSecret: SECRET });
  harness = await startHarness({
    ...options,
    server: { appSecret: SECRET, webhookUrl: target.url, ...options.server },
  });
  return { h: harness, t: target };
}

/** Call a tool and check that no secret appears anywhere in the result. */
async function call(name: string, args: Record<string, unknown> = {}): Promise<CallOutcome> {
  if (harness === undefined) throw new Error('no harness');
  const outcome = await harness.call(name, args);
  expectNoSecrets(outcome.result);
  return outcome;
}

/** The `error` body of an error result. */
function errorOf(outcome: CallOutcome): Record<string, unknown> {
  expect(outcome.isError, outcome.summary).toBe(true);
  expect(outcome.structured).toBeUndefined();
  return (outcome.json as { error: Record<string, unknown> }).error;
}

async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function tempRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'myna-replay-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

const builder = new WebhookSimulator({ appSecret: 'fixture-secret' });

/** A recorded webhook file holding one inbound text. */
function recording(body: string, receivedAt?: string): RecordedWebhook {
  return {
    meta: { recordedOn: '2026-09-30', ...(receivedAt === undefined ? {} : { receivedAt }) },
    body: builder.build('message.text', { body }),
  };
}

const textOf = (event: WebhookEvent | undefined) => (event as { text?: string } | undefined)?.text;

describe('the simulator tools', () => {
  it('carry the hint profiles of the tool table, and reach only loopback', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const expected = {
      simulate_event: 'local',
      simulate_build: 'read-local',
      simulate_replay: 'local',
      simulate_loop: 'local-idempotent',
    } as const;
    for (const tool of simulatorTools) {
      expect(tool.hints).toBe(expected[tool.name as keyof typeof expected]);
    }
    for (const [name, profile] of Object.entries(expected)) {
      expect(byName.get(name)?.annotations).toEqual({ ...HINTS[profile] });
      expect(byName.get(name)?.annotations?.openWorldHint).toBe(false);
    }
  });

  it('offer exactly the webhook event names', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    for (const name of ['simulate_event', 'simulate_build']) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema as unknown as {
        properties: { event: { enum: string[] } };
        required: string[];
      };
      expect(schema.properties.event.enum).toEqual([...WEBHOOK_EVENT_NAMES]);
      expect(schema.required).toContain('event');
    }
  });
});

describe('simulate_event', () => {
  it('delivers a signed inbound text to the endpoint', async () => {
    const { t } = await setUp();
    const outcome = await call('simulate_event', {
      event: 'message.text',
      input: { body: 'hi' },
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(t.events).toHaveLength(1);
    const [event] = t.events;
    expect(event?.name).toBe('message.text');
    expect(textOf(event)).toBe('hi');
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      event: 'message.text',
      url: t.url,
      status: 200,
      messageId: (event as { messageId: string }).messageId,
    });
    expect(outcome.summary).toMatch(
      /^\[dry run\] Delivered message\.text to the endpoint: HTTP 200/,
    );
    expect(outcome.summary).not.toContain('hi.');
  });

  it('adds the payload on request', async () => {
    await setUp();
    const outcome = await call('simulate_event', {
      event: 'message.text',
      input: { body: 'hi', from: ALICE },
      includePayload: true,
    });
    const payload = WebhookPayloadSchema.parse(outcome.structured?.payload);
    expect(itemIdOf(payload)).toBe(outcome.structured?.messageId);
    expect(JSON.stringify(payload)).toContain(ALICE);
  });

  it.each([...WEBHOOK_EVENT_NAMES])('delivers %s with its defaults', async (name) => {
    const { t } = await setUp();
    const outcome = await call('simulate_event', { event: name });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured?.status).toBe(200);
    expect(t.events.map((event) => event.name)).toEqual([name]);
  });

  it('delivers to an explicit loopback url instead of the configured one', async () => {
    const { t } = await setUp({ server: { webhookUrl: undefined } });
    const other = await startWebhookTarget({ appSecret: SECRET, path: '/other' });
    cleanups.push(() => other.close());
    const outcome = await call('simulate_event', { event: 'status.read', url: other.url });
    expect(outcome.structured?.url).toBe(other.url);
    expect(other.events.map((event) => event.name)).toEqual(['status.read']);
    expect(t.events).toEqual([]);
  });

  it('refuses a url that is not on this machine before building anything', async () => {
    await setUp();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const url of ['http://example.com/hook', 'ftp://127.0.0.1/hook', 'not a url']) {
      const error = errorOf(await call('simulate_event', { event: 'message.text', url }));
      expect(error).toMatchObject({ kind: 'url_not_loopback', retryable: false });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('needs a url or MYNA_MCP_WEBHOOK_URL', async () => {
    await setUp({ server: { webhookUrl: undefined } });
    const error = errorOf(await call('simulate_event', { event: 'message.text' }));
    expect(error).toMatchObject({ kind: 'config', retryable: false });
    expect(error.hint).toContain('MYNA_MCP_WEBHOOK_URL');
  });

  it('needs the app secret, and names it', async () => {
    const { t } = await setUp({ server: { appSecret: undefined } });
    const outcome = await call('simulate_event', { event: 'message.text' });
    const error = errorOf(outcome);
    expect(error.kind).toBe('config');
    expect(error.message).toContain('MYNA_APP_SECRET');
    expect(t.events).toEqual([]);
  });

  it('reports a refusal by an endpoint that verifies with another secret', async () => {
    harness = await startHarness({ server: { appSecret: SECRET } });
    target = await startWebhookTarget({ appSecret: 'another-secret' });
    const outcome = await call('simulate_event', { event: 'message.text', url: target.url });
    const error = errorOf(outcome);
    expect(error).toMatchObject({ kind: 'endpoint_rejected', httpStatus: 401, retryable: false });
    expect(error.hint).toContain('MYNA_APP_SECRET');
    expect(outcome.summary).toContain('401');
    expect(target.events).toEqual([]);
  });

  it('reports an endpoint that is not listening', async () => {
    await setUp();
    const url = `http://127.0.0.1:${await closedPort()}/webhook`;
    const error = errorOf(await call('simulate_event', { event: 'message.text', url }));
    expect(error).toMatchObject({ kind: 'network', retryable: true });
    expect(error.message).toContain('Nothing answered at 127.0.0.1:');
  });

  it('refuses a field the event does not take, naming it', async () => {
    const { t } = await setUp();
    const error = errorOf(
      await call('simulate_event', { event: 'message.text', input: { caption: 'x' } }),
    );
    expect(error.kind).toBe('validation');
    expect(error.issues).toEqual([
      { path: ['input', 'caption'], message: expect.stringContaining('message.text takes') },
    ]);
    expect(t.events).toEqual([]);
  });

  it('refuses a field the schema does not know', async () => {
    const { t } = await setUp();
    const outcome = await call('simulate_event', {
      event: 'message.text',
      input: { bodyText: 'x' },
    });
    expect(outcome.isError).toBe(true);
    expect(t.events).toEqual([]);
  });
});

describe('simulate_build', () => {
  it.each([...WEBHOOK_EVENT_NAMES])('builds %s as one event of that name', async (name) => {
    harness = await startHarness();
    const outcome = await call('simulate_build', { event: name });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured?.event).toBe(name);
    const payload = WebhookPayloadSchema.parse(outcome.structured?.payload);
    const { events, issues } = toWebhookEvents(payload);
    expect(issues).toEqual([]);
    expect(events.map((event) => event.name)).toEqual([name]);
  });

  it('works without an app secret and makes no request', async () => {
    harness = await startHarness();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const before = harness.graph.requests.length;
    const outcome = await call('simulate_build', {
      event: 'status.failed',
      input: { messageId: 'wamid.X', recipientId: ALICE, code: 131026, callbackData: 'cb' },
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(harness.graph.requests).toHaveLength(before);
    const [event] = toWebhookEvents(outcome.structured?.payload).events;
    expect(event).toMatchObject({
      name: 'status.failed',
      messageId: 'wamid.X',
      recipientId: ALICE,
      callbackData: 'cb',
      errors: [{ code: 131026, category: 'recipient' }],
    });
    expect(outcome.summary).toBe(
      '[dry run] Built a status.failed payload with id wamid.X; nothing was delivered.',
    );
  });

  it('applies the overrides of the event’s builder', async () => {
    harness = await startHarness();
    const outcome = await call('simulate_build', {
      event: 'message.edit',
      input: {
        originalMessageId: 'wamid.ORIGINAL',
        message: { type: 'text', text: { body: 'fixed' } },
      },
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    const [event] = toWebhookEvents(outcome.structured?.payload).events;
    expect(event?.name).toBe('message.edit');
    expect(JSON.stringify(outcome.structured?.payload)).toContain('wamid.ORIGINAL');
  });

  it('builds a business username change from its username, status and context', async () => {
    harness = await startHarness();
    const outcome = await call('simulate_build', {
      event: 'phone_number.username',
      input: { username: 'myna.shop', status: 'approved', context: 'revoked', time: 1790000000 },
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    const [event] = toWebhookEvents(outcome.structured?.payload).events;
    expect(event).toMatchObject({
      name: 'phone_number.username',
      username: 'myna.shop',
      status: 'approved',
      context: 'revoked',
    });
    expect(event?.key).toMatch(/^phone_number\.username:.*:approved:myna\.shop:1790000000$/);

    const deleted = await call('simulate_build', {
      event: 'phone_number.username',
      input: { status: 'deleted' },
    });
    const [gone] = toWebhookEvents(deleted.structured?.payload).events;
    expect(gone).toMatchObject({ name: 'phone_number.username', status: 'deleted' });
    expect(gone).toHaveProperty('username', undefined);
  });

  it('refuses a username field for an event that does not take it', async () => {
    harness = await startHarness();
    const error = errorOf(
      await call('simulate_build', { event: 'phone_number.name', input: { context: 'revoked' } }),
    );
    expect(error.kind).toBe('validation');
    expect(error.issues).toEqual([
      {
        path: ['input', 'context'],
        message: 'phone_number.name takes time, decision, requestedName, rejectionReason',
      },
    ]);
  });

  it('names users by user id, username and parent id from the identity inputs', async () => {
    harness = await startHarness();
    const message = await call('simulate_build', {
      event: 'message.text',
      input: { from: null, fromUserId: 'US.71', username: 'ana.k', parentUserId: 'US.ENT.72' },
    });
    expect(message.isError, message.summary).toBe(false);
    const [text] = toWebhookEvents(message.structured?.payload).events;
    expect(text).toMatchObject({
      name: 'message.text',
      user: {
        key: 'US.71',
        userId: 'US.71',
        parentUserId: 'US.ENT.72',
        phone: undefined,
        username: 'ana.k',
      },
    });

    const status = await call('simulate_build', {
      event: 'status.read',
      input: { recipientId: ALICE, username: 'ana.k', parentUserId: 'US.ENT.72' },
    });
    const [read] = toWebhookEvents(status.structured?.payload).events;
    expect(read).toMatchObject({
      name: 'status.read',
      contact: { wa_id: ALICE, profile: { username: 'ana.k' }, parent_user_id: 'US.ENT.72' },
      user: { phone: ALICE, username: 'ana.k', parentUserId: 'US.ENT.72' },
    });
    expect(read?.name === 'status.read' && read.user?.key).toMatch(/^US\.\d{20}$/);

    const preference = await call('simulate_build', {
      event: 'user.preference',
      input: { waId: null, userId: 'US.73', username: 'ana.k', parentUserId: 'US.ENT.72' },
    });
    const [stop] = toWebhookEvents(preference.structured?.payload).events;
    expect(stop).toMatchObject({
      name: 'user.preference',
      user: { key: 'US.73', username: 'ana.k', parentUserId: 'US.ENT.72' },
    });
  });

  it('takes null for each user id, building the phone-number-only shape', async () => {
    harness = await startHarness();
    const cases = [
      ['message.text', { from: BOB, fromUserId: null }, 'from_user_id'],
      ['status.delivered', { recipientId: BOB, recipientUserId: null }, 'recipient_user_id'],
      ['user.preference', { waId: BOB, userId: null }, 'user_id'],
    ] as const;
    for (const [event, input, field] of cases) {
      const outcome = await call('simulate_build', { event, input });
      expect(outcome.isError, outcome.summary).toBe(false);
      expect(JSON.stringify(outcome.structured?.payload)).not.toContain(`"${field}"`);
      const [built] = toWebhookEvents(outcome.structured?.payload).events;
      expect(built).toMatchObject({
        name: event,
        user: { key: BOB, phone: BOB, userId: undefined },
      });
    }
  });

  it('builds a user id change for systemType user_changed_user_id', async () => {
    harness = await startHarness();
    const outcome = await call('simulate_build', {
      event: 'message.system',
      input: { from: null, fromUserId: 'US.71', systemType: 'user_changed_user_id' },
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    const [event] = toWebhookEvents(outcome.structured?.payload).events;
    expect(event).toMatchObject({
      name: 'message.system',
      identityChange: {
        type: 'user_changed_user_id',
        previous: { userId: 'US.71', phone: undefined },
        current: { userId: expect.stringMatching(/^US\.\d{20}$/), phone: undefined },
      },
    });
  });

  it('refuses identity inputs an event does not take, and a sender named by nothing', async () => {
    harness = await startHarness();
    const system = errorOf(
      await call('simulate_build', { event: 'message.system', input: { username: 'ana.k' } }),
    );
    expect(system.kind).toBe('validation');
    expect(system.issues).toEqual([
      { path: ['input', 'username'], message: expect.stringMatching(/^message\.system takes /) },
    ]);
    const sent = errorOf(
      await call('simulate_build', { event: 'status.sent', input: { username: 'ana.k' } }),
    );
    expect(sent.issues).toEqual([
      { path: ['input', 'username'], message: expect.stringMatching(/^status\.sent takes /) },
    ]);
    const text = errorOf(
      await call('simulate_build', {
        event: 'message.text',
        input: { systemType: 'user_changed_number' },
      }),
    );
    expect(text.issues).toEqual([
      { path: ['input', 'systemType'], message: expect.stringMatching(/^message\.text takes /) },
    ]);
    const unknownType = await call('simulate_build', {
      event: 'message.system',
      input: { systemType: 'other' },
    });
    expect(unknownType.isError).toBe(true);
    expect(unknownType.structured).toBeUndefined();
    const nobody = errorOf(
      await call('simulate_build', {
        event: 'message.text',
        input: { from: null, fromUserId: null },
      }),
    );
    expect(nobody.kind).toBe('validation');
    expect(nobody.message).toContain('Cannot build message.text');
  });

  it('refuses an error message given as an object, and an edit given as a string', async () => {
    harness = await startHarness();
    const failed = errorOf(
      await call('simulate_build', { event: 'status.failed', input: { message: { a: 1 } } }),
    );
    expect(failed.issues).toEqual([
      { path: ['input', 'message'], message: 'expected the error’s message, a string' },
    ]);
    const edit = errorOf(
      await call('simulate_build', { event: 'message.edit', input: { message: 'x' } }),
    );
    expect(edit.issues).toEqual([
      { path: ['input', 'message'], message: 'expected the edited message, an object' },
    ]);
  });

  it('turns a value the builder refuses into a validation error', async () => {
    harness = await startHarness();
    const error = errorOf(
      await call('simulate_build', { event: 'template.status', input: { time: '9'.repeat(400) } }),
    );
    expect(error.kind).toBe('validation');
    expect(error.message).toContain('Cannot build template.status');
  });
});

describe('the build input', () => {
  it('lists, for every event, fields that the input schema has', () => {
    const fields = new Set(Object.keys(SimulatedEventInputSchema.shape));
    expect(Object.keys(BUILD_INPUT_FIELDS)).toEqual([...WEBHOOK_EVENT_NAMES]);
    const used = new Set(Object.values(BUILD_INPUT_FIELDS).flat());
    expect([...used].sort()).toEqual([...fields].sort());
  });

  it('describes every field', () => {
    for (const [key, schema] of Object.entries(SimulatedEventInputSchema.shape)) {
      expect(schema.description, key).toBeTruthy();
    }
  });

  it('passes the fields an event takes through unchanged', () => {
    const input = { body: 'x', from: null, timestamp: 1_700_000_000 };
    expect(checkBuildInput('message.text', input)).toBe(input);
    expect(checkBuildInput('message.text', undefined)).toEqual({});
    expect(checkBuildInput('message.text', { caption: undefined })).toEqual({
      caption: undefined,
    });
    expect(() => checkBuildInput('status.read', { body: 'x' })).toThrow('does not fit status.read');
  });
});

describe('targetUrl', () => {
  const settings = (webhookUrl?: string) =>
    ({ settings: { webhookUrl } }) as unknown as Parameters<typeof targetUrl>[0];

  it('prefers the url given, falls back to the configured one, and accepts loopback only', () => {
    expect(targetUrl(settings('http://127.0.0.1:1/a'), undefined)).toBe('http://127.0.0.1:1/a');
    expect(targetUrl(settings('http://127.0.0.1:1/a'), 'http://localhost:2/b')).toBe(
      'http://localhost:2/b',
    );
    expect(targetUrl(settings(), 'http://[::1]:3/c')).toBe('http://[::1]:3/c');
    expect(() => targetUrl(settings(), undefined)).toThrow('no webhook URL');
    expect(() => targetUrl(settings(), 'http://10.0.0.1/a')).toThrow('not an http or https URL');
  });
});

describe('simulate_replay', () => {
  async function fixtures(root: string, files: Record<string, unknown>): Promise<void> {
    await mkdir(join(root, 'fixtures'), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      await writeFile(
        join(root, 'fixtures', name),
        typeof content === 'string' ? content : JSON.stringify(content),
      );
    }
  }

  it('delivers every file below a directory in file-name order', async () => {
    const root = await tempRoot();
    await fixtures(root, {
      'c.json': recording('third'),
      'a.json': recording('first'),
      'notes.txt': 'not a recording',
      'b.json': recording('second'),
    });
    const { t } = await setUp({ server: { root } });
    const outcome = await call('simulate_replay', { path: 'fixtures' });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      url: t.url,
      delivered: 3,
      results: [
        { file: 'fixtures/a.json', status: 200 },
        { file: 'fixtures/b.json', status: 200 },
        { file: 'fixtures/c.json', status: 200 },
      ],
    });
    expect(t.events.map(textOf)).toEqual(['first', 'second', 'third']);
    expect(outcome.summary).toBe(
      '[dry run] Replayed 3 recorded webhooks to the endpoint, each answered with 2xx.',
    );
  });

  it('replays one file, given by an absolute path inside the root', async () => {
    const root = await tempRoot();
    await fixtures(root, { 'one.json': recording('only') });
    const { t } = await setUp({ server: { root } });
    const outcome = await call('simulate_replay', { path: join(root, 'fixtures', 'one.json') });
    expect(outcome.structured?.results).toEqual([{ file: 'fixtures/one.json', status: 200 }]);
    expect(t.events.map(textOf)).toEqual(['only']);
  });

  it('names a malformed file, relative to the root, and delivers nothing', async () => {
    const root = await tempRoot();
    await fixtures(root, {
      'a.json': recording('first'),
      'b.json': { meta: { recordedOn: 'yesterday' }, body: {} },
      'c.json': recording('third'),
    });
    const { t } = await setUp({ server: { root } });
    const error = errorOf(await call('simulate_replay', { path: 'fixtures' }));
    expect(error.kind).toBe('file');
    expect(error.message).toContain('fixtures/b.json');
    expect(error.message).toContain('meta.recordedOn');
    expect(error.message).not.toContain(root);
    expect(t.events).toEqual([]);
  });

  it('names a file that is not JSON', async () => {
    const root = await tempRoot();
    await fixtures(root, { 'broken.json': '{ not json' });
    await setUp({ server: { root } });
    const error = errorOf(await call('simulate_replay', { path: 'fixtures/broken.json' }));
    expect(error).toMatchObject({ kind: 'file' });
    expect(error.message).toContain('fixtures/broken.json is not a JSON file');
  });

  it('refuses a directory without recordings, and a path that does not exist', async () => {
    const root = await tempRoot();
    await fixtures(root, { 'notes.txt': 'x' });
    await setUp({ server: { root } });
    expect(errorOf(await call('simulate_replay', { path: 'fixtures' }))).toMatchObject({
      kind: 'file',
      message: 'fixtures holds no .json files.',
    });
    expect(errorOf(await call('simulate_replay', { path: 'missing' }))).toMatchObject({
      kind: 'file',
    });
  });

  it('refuses more files than one call replays', async () => {
    const root = await tempRoot();
    const many = Object.fromEntries(
      Array.from({ length: MYNA_MCP_DEFAULTS.replayMaxFiles + 1 }, (_, i) => [`${i}.json`, '{}']),
    );
    await fixtures(root, many);
    const { t } = await setUp({ server: { root } });
    const error = errorOf(await call('simulate_replay', { path: 'fixtures' }));
    expect(error.kind).toBe('file');
    expect(error.message).toContain(`at most ${MYNA_MCP_DEFAULTS.replayMaxFiles}`);
    expect(t.events).toEqual([]);
  });

  it('refuses paths that lead outside the root', async () => {
    const root = await tempRoot();
    const outside = await tempRoot();
    await writeFile(join(outside, 'outside.json'), JSON.stringify(recording('escaped')));
    await symlink(join(outside, 'outside.json'), join(root, 'link.json'));
    const { t } = await setUp({ server: { root } });
    for (const path of ['../outside.json', join(outside, 'outside.json'), 'link.json']) {
      const error = errorOf(await call('simulate_replay', { path }));
      expect(error.kind, path).toBe('path_not_allowed');
    }
    expect(t.events).toEqual([]);
  });

  it('skips symbolic links inside a replayed directory', async () => {
    const root = await tempRoot();
    const outside = await tempRoot();
    await writeFile(join(outside, 'outside.json'), JSON.stringify(recording('escaped')));
    await fixtures(root, { 'a.json': recording('inside') });
    await symlink(join(outside, 'outside.json'), join(root, 'fixtures', 'b.json'));
    await symlink(outside, join(root, 'fixtures', 'linked'));
    const { t } = await setUp({ server: { root } });
    const outcome = await call('simulate_replay', { path: 'fixtures' });
    expect(outcome.structured?.results).toEqual([{ file: 'fixtures/a.json', status: 200 }]);
    expect(t.events.map(textOf)).toEqual(['inside']);
  });

  it('refuses a maxDelayMs over the cap in the schema', async () => {
    const root = await tempRoot();
    await fixtures(root, { 'a.json': recording('first') });
    const { t } = await setUp({ server: { root } });
    const outcome = await call('simulate_replay', {
      path: 'fixtures',
      timing: 'recorded',
      maxDelayMs: MYNA_MCP_DEFAULTS.replayMaxDelayMs + 1_000,
    });
    expect(outcome.isError).toBe(true);
    expect(t.events).toEqual([]);
  });

  it('keeps the recorded gaps with timing recorded', async () => {
    const root = await tempRoot();
    await fixtures(root, {
      'a.json': recording('first', '2026-09-30T10:00:00.000Z'),
      'b.json': recording('second', '2026-09-30T10:00:00.120Z'),
    });
    const { t } = await setUp({ server: { root } });
    const startedAt = Date.now();
    const outcome = await call('simulate_replay', { path: 'fixtures', timing: 'recorded' });
    expect(outcome.structured?.delivered).toBe(2);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    expect(t.events.map(textOf)).toEqual(['first', 'second']);
  });

  it('stops before a wait that would outlast the tool timeout, and says what was delivered', async () => {
    const root = await tempRoot();
    await fixtures(root, {
      'a.json': recording('first', '2026-09-30T10:00:00Z'),
      'b.json': recording('second', '2026-09-30T10:00:05Z'),
    });
    const { t } = await setUp({ server: { root, toolTimeoutMs: 1_000 } });
    const outcome = await call('simulate_replay', { path: 'fixtures', timing: 'recorded' });
    const error = errorOf(outcome);
    expect(error.kind).toBe('timeout');
    expect(error.message).toContain('1 of 2 files were delivered');
    expect(t.events.map(textOf)).toEqual(['first']);
  });

  it('stops at the first file the endpoint refuses', async () => {
    const root = await tempRoot();
    await fixtures(root, { 'a.json': recording('first'), 'b.json': recording('second') });
    harness = await startHarness({ server: { appSecret: SECRET, root } });
    target = await startWebhookTarget({ appSecret: 'another-secret' });
    const error = errorOf(await call('simulate_replay', { path: 'fixtures', url: target.url }));
    expect(error).toMatchObject({ kind: 'endpoint_rejected', httpStatus: 401 });
    expect(error.message).toContain('fixtures/a.json');
    expect(error.message).toContain('0 of 2 files were delivered');
  });

  it('needs the app secret', async () => {
    const root = await tempRoot();
    await fixtures(root, { 'a.json': recording('first') });
    await setUp({ server: { root, appSecret: undefined } });
    const error = errorOf(await call('simulate_replay', { path: 'fixtures' }));
    expect(error.kind).toBe('config');
    expect(error.message).toContain('MYNA_APP_SECRET');
  });
});

describe('replayWaits', () => {
  const at = (receivedAt?: string) => recording('x', receivedAt);

  it('waits the recorded gaps, divided by speed and capped', () => {
    const recordings = [
      at('2026-09-30T10:00:00.000Z'),
      at('2026-09-30T10:00:01.000Z'),
      at('2026-09-30T10:00:11.000Z'),
      at(),
      at('2026-09-30T10:00:12.000Z'),
      at('2026-09-30T10:00:11.000Z'),
    ];
    expect(replayWaits(recordings, 'recorded', 2, 4_000)).toEqual([0, 500, 4_000, 0, 0, 0]);
    expect(replayWaits(recordings, 'none', 1, 5_000)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe('simulate_loop', () => {
  /** The status events the target saw, as `messageId status` lines. */
  const statusLines = (t: WebhookTarget) =>
    t.events
      .filter((event) => event.name.startsWith('status.'))
      .map((event) => `${(event as { messageId: string }).messageId} ${event.name.slice(7)}`);

  async function send(to: string, extra: Record<string, unknown> = {}): Promise<string> {
    const outcome = await call('send_text', { to, body: 'hello', ...extra });
    expect(outcome.isError, outcome.summary).toBe(false);
    return outcome.structured?.messageId as string;
  }

  it('delivers sent, delivered and read for each send, and only new ones next time', async () => {
    const { h, t } = await setUp();
    const a = await send(ALICE, { callbackData: 'order-42' });
    const b = await send(BOB);

    const outcome = await call('simulate_loop');
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      url: t.url,
      delivered: 6,
      statuses: [
        { messageId: a, status: 'sent' },
        { messageId: b, status: 'sent' },
        { messageId: a, status: 'delivered' },
        { messageId: b, status: 'delivered' },
        { messageId: a, status: 'read' },
        { messageId: b, status: 'read' },
      ],
    });
    expect(statusLines(t).filter((line) => line.startsWith(a))).toEqual([
      `${a} sent`,
      `${a} delivered`,
      `${a} read`,
    ]);
    expect(t.statuses.get(a)).toBe('read');
    expect(t.statuses.get(b)).toBe('read');
    const callbackData = t.events
      .filter((event) => (event as { messageId?: string }).messageId === a)
      .map((event) => (event as { callbackData?: string }).callbackData);
    expect(callbackData).toEqual(['order-42', 'order-42', 'order-42']);
    expect(outcome.summary).toBe(
      '[dry run] Delivered 6 status webhooks (2 sent, 2 delivered, 2 read) to the endpoint.',
    );

    const again = await call('simulate_loop');
    expect(again.structured).toMatchObject({ delivered: 0, statuses: [] });
    expect(again.summary).toContain('nothing to deliver');
    expect([...h.runtime.ctx.loops.keys()]).toEqual([`forward ${t.url}`]);
  });

  it('turns the next send to a recipient into one failed status', async () => {
    const { t } = await setUp();
    const a = await send(`+${ALICE}`);
    const b = await send(BOB);
    const outcome = await call('simulate_loop', {
      failures: [{ to: `+1 (555) 000-1111`, code: 131026 }],
    });
    expect(outcome.structured?.statuses).toEqual([
      { messageId: a, status: 'failed' },
      { messageId: b, status: 'sent' },
      { messageId: b, status: 'delivered' },
      { messageId: b, status: 'read' },
    ]);
    const failed = t.events.filter((event) => event.name === 'status.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      messageId: a,
      errors: [{ code: 131026, category: 'recipient', retryable: false }],
    });
    expect(t.statuses.get(a)).toBe('failed');
  });

  it('delivers the statuses of a send by recipient, and fails it by that user id, whole', async () => {
    const { t } = await setUp();
    const sendTo = async (recipient: string) => {
      const outcome = await call('send_text', { recipient, body: 'hello' });
      expect(outcome.isError, outcome.summary).toBe(false);
      return outcome.structured?.messageId as string;
    };
    const a = await sendTo('US.abc123');
    const b = await sendTo('GB.abc123');
    const c = await send(ALICE);
    const outcome = await call('simulate_loop', {
      failures: [
        { to: 'US.abc123', code: 131026 },
        { to: ALICE, code: 131047 },
      ],
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(t.statuses.get(a)).toBe('failed');
    expect(t.statuses.get(b)).toBe('read');
    expect(t.statuses.get(c)).toBe('failed');
  });

  it('delivers sent, delivered and read for a send by recipient with no failure queued', async () => {
    const { t } = await setUp();
    const outcome = await call('send_text', { recipient: 'US.abc123', body: 'hello' });
    const id = outcome.structured?.messageId as string;
    const delivered = await call('simulate_loop');
    expect(delivered.structured?.statuses).toEqual([
      { messageId: id, status: 'sent' },
      { messageId: id, status: 'delivered' },
      { messageId: id, status: 'read' },
    ]);
    expect(t.statuses.get(id)).toBe('read');
  });

  it('keeps a failure for a later send, then spends it', async () => {
    const { t } = await setUp();
    const first = await call('simulate_loop', { failures: [{ to: BOB, code: 131047 }] });
    expect(first.structured?.delivered).toBe(0);
    expect(first.summary).toContain('1 failure waits for a matching send');

    const b1 = await send(BOB);
    await call('simulate_loop');
    const b2 = await send(BOB);
    await call('simulate_loop');
    expect(t.statuses.get(b1)).toBe('failed');
    expect(t.statuses.get(b2)).toBe('read');
  });

  it('matches a failure by message id', async () => {
    const { t } = await setUp();
    const a = await send(ALICE);
    const b = await send(ALICE);
    await call('simulate_loop', { failures: [{ messageId: b, code: 131049 }] });
    expect(t.statuses.get(a)).toBe('read');
    expect(t.statuses.get(b)).toBe('failed');
  });

  it('refuses a failure that names no send', async () => {
    const { t } = await setUp();
    await send(ALICE);
    const error = errorOf(await call('simulate_loop', { failures: [{ code: 131026 }] }));
    expect(error).toMatchObject({ kind: 'validation' });
    expect(error.issues).toEqual([
      { path: ['failures', 0], message: 'name the send to fail: to, messageId or both' },
    ]);
    expect(t.events).toEqual([]);
  });

  it('delivers in reverse order on request, and the folded status still ends at read', async () => {
    const { h, t } = await setUp();
    const a = await send(ALICE);
    const outcome = await call('simulate_loop', { order: 'reverse' });
    expect(outcome.structured?.statuses).toEqual([
      { messageId: a, status: 'read' },
      { messageId: a, status: 'delivered' },
      { messageId: a, status: 'sent' },
    ]);
    expect(statusLines(t)).toEqual([`${a} read`, `${a} delivered`, `${a} sent`]);
    expect(t.statuses.get(a)).toBe('read');
    expect([...h.runtime.ctx.loops.keys()]).toEqual([`reverse ${t.url}`]);
  });

  it('keeps one loop per url', async () => {
    const { t } = await setUp();
    const other = await startWebhookTarget({ appSecret: SECRET });
    cleanups.push(() => other.close());
    const a = await send(ALICE);
    await call('simulate_loop');
    await call('simulate_loop', { url: other.url });
    expect(t.statuses.get(a)).toBe('read');
    expect(other.statuses.get(a)).toBe('read');
    expect(harness?.runtime.ctx.loops.size).toBe(2);
  });

  it('works only in a dry run', async () => {
    const { h, t } = await setUp({ live: true });
    const outcome = await call('simulate_loop');
    expect(errorOf(outcome)).toMatchObject({ kind: 'dry_run_only', retryable: false });
    expect(t.events).toEqual([]);
    expect(h.runtime.ctx.loops.size).toBe(0);
  });

  it('needs the app secret', async () => {
    await setUp({ server: { appSecret: undefined } });
    await send(ALICE);
    const error = errorOf(await call('simulate_loop'));
    expect(error.kind).toBe('config');
    expect(error.message).toContain('MYNA_APP_SECRET');
  });

  it('reports an endpoint that refuses the statuses', async () => {
    harness = await startHarness({ server: { appSecret: SECRET } });
    target = await startWebhookTarget({ appSecret: 'another-secret' });
    await send(ALICE);
    const error = errorOf(await call('simulate_loop', { url: target.url }));
    expect(error).toMatchObject({ kind: 'endpoint_rejected', httpStatus: 401 });
    expect(error.message).toContain('3 of 3 status webhooks');
  });

  it('reports an endpoint that is not listening', async () => {
    await setUp();
    await send(ALICE);
    const url = `http://127.0.0.1:${await closedPort()}/webhook`;
    const error = errorOf(await call('simulate_loop', { url }));
    expect(error).toMatchObject({ kind: 'network', retryable: true });
    expect(error.message).toContain('stay queued');
  });
});

describe('planFor', () => {
  const message = (id: string, to: string): AcceptedMessage => ({
    id,
    phoneNumberId: '1',
    payload: { to },
    acceptedAt: new Date(0),
  });
  const messageToUser = (id: string, recipient: string): AcceptedMessage => ({
    id,
    phoneNumberId: '1',
    payload: { recipient },
    acceptedAt: new Date(0),
  });

  it('matches a send by recipient against a user id, whole', () => {
    const queue = [{ to: 'US.abc123', messageId: undefined, code: 3 }];
    expect(planFor(messageToUser('wamid.A', 'GB.abc123'), queue)).toEqual([
      'sent',
      'delivered',
      'read',
    ]);
    expect(planFor(message('wamid.A', '123'), queue)).toEqual(['sent', 'delivered', 'read']);
    expect(planFor(messageToUser('wamid.A', 'US.abc123'), queue)).toEqual([
      { status: 'failed', code: 3 },
    ]);
    expect(queue).toEqual([]);
  });

  it('spends the first failure every given field of which matches', () => {
    const queue = [
      { to: '111', messageId: 'wamid.B', code: 1 },
      { to: '111', messageId: undefined, code: 2 },
    ];
    expect(planFor(message('wamid.A', '+111'), queue)).toEqual([{ status: 'failed', code: 2 }]);
    expect(planFor(message('wamid.A', '111'), queue)).toEqual(['sent', 'delivered', 'read']);
    expect(planFor(message('wamid.B', '111'), queue)).toEqual([{ status: 'failed', code: 1 }]);
    expect(queue).toEqual([]);
  });
});
