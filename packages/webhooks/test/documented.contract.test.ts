import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type WebhookPayload, WebhookPayloadSchema } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { isWebhookEventName } from '../src/events/names.js';
import {
  toWebhookEvents,
  type WebhookEvent,
  type WebhookEventName,
  WebhookRouter,
} from '../src/index.js';
import { computeSignature } from '../src/signature.js';
import { listFixtureFiles } from './support/fixtures.js';

// Webhook shapes written by hand from Meta's documentation, for payloads the
// test app has not recorded yet. They live apart from the recorded fixtures and
// use the scrubber's placeholders only. Each must parse with Meta's schema and
// come back unchanged, and a router must turn it into the events its meta lists
// with the identities the documentation describes.

/** `packages/webhooks/test/documented/`. */
const DOCUMENTED_DIR = fileURLToPath(new URL('./documented/', import.meta.url));

const APP_SECRET = 'documented-test-secret';

/** A webhook shape written from Meta's documentation. */
interface DocumentedWebhook {
  /** Path below the documented directory, e.g. `system/user-changed-number.json`. */
  readonly file: string;
  readonly meta: {
    /** The documentation page it was written from, and the date the page was updated. */
    readonly source: string;
    /** The day it was written, `YYYY-MM-DD`. */
    readonly writtenOn: string;
    /** The event names the body splits into, in order. */
    readonly events: ReadonlyArray<WebhookEventName>;
  };
  readonly body: WebhookPayload;
}

/** Check one file's shape, naming the file and the field at fault. */
function parseDocumented(value: unknown, file: string): DocumentedWebhook {
  const fail = (what: string): never => {
    throw new Error(`Documented webhook ${file}: ${what}`);
  };
  if (!isRecord(value)) return fail('is not an object');
  const { meta, body } = value;
  if (!isRecord(meta)) return fail('meta is not an object');
  if (typeof meta.source !== 'string' || meta.source.trim() === '') {
    return fail('meta.source must name the page');
  }
  if (typeof meta.writtenOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(meta.writtenOn)) {
    return fail('meta.writtenOn must be YYYY-MM-DD');
  }
  const { events } = meta;
  if (!Array.isArray(events) || events.length === 0 || !events.every(isWebhookEventName)) {
    return fail('meta.events must list event names');
  }
  if (!isRecord(body)) return fail('body is not an object');
  return {
    file,
    meta: { source: meta.source, writtenOn: meta.writtenOn, events },
    body: body as WebhookPayload,
  };
}

/** Every documented webhook below `root`, in file-name order. */
function loadDocumented(root: string = DOCUMENTED_DIR): DocumentedWebhook[] {
  return listFixtureFiles(root).map((file) =>
    parseDocumented(JSON.parse(readFileSync(join(root, file), 'utf8')), file),
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The events a router hands its handlers for `body`, sent signed as Meta would. */
async function route(body: WebhookPayload): Promise<WebhookEvent[]> {
  const events: WebhookEvent[] = [];
  const router = new WebhookRouter({
    appSecret: APP_SECRET,
    verifyToken: 'documented-test-token',
    dedupe: false,
    onError: (error) => {
      throw error;
    },
  });
  router.on('*', (event) => {
    events.push(event);
  });
  const rawBody = new TextEncoder().encode(JSON.stringify(body));
  const response = await router.handle({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': computeSignature(rawBody, APP_SECRET),
    },
    rawBody,
  });
  expect(response.status).toBe(200);
  return events;
}

const documented = loadDocumented();

/** The one documented webhook in `file`. */
function load(file: string): DocumentedWebhook {
  const found = documented.find((webhook) => webhook.file === file);
  if (found === undefined) throw new Error(`No documented webhook ${file}`);
  return found;
}

/** The single event a router makes of `file`. */
async function eventOf(file: string): Promise<WebhookEvent> {
  const events = await route(load(file).body);
  expect(events).toHaveLength(1);
  return events[0] as WebhookEvent;
}

describe('documented webhooks', () => {
  it('cover every shape the identity documentation describes', () => {
    expect(documented.map((webhook) => webhook.file)).toEqual([
      'business-username/approved-after-revoke.json',
      'business-username/deleted.json',
      'messages/text-parent-ids.json',
      'messages/text-user-id-only.json',
      'statuses/delivered-contacts.json',
      'statuses/failed-phone-number.json',
      'system/user-changed-number.json',
      'system/user-changed-user-id.json',
    ]);
    for (const webhook of documented) {
      expect(webhook.meta.source, webhook.file).toBe(
        'Business-scoped user IDs (Meta for Developers), updated 2026-09-15',
      );
      expect(webhook.meta.writtenOn, webhook.file).toBe('2026-10-11');
    }
  });

  it.each(documented.map((webhook) => [webhook.file, webhook] as const))(
    '%s parses unchanged and splits into the events its meta lists',
    async (_file, webhook) => {
      expect(WebhookPayloadSchema.parse(webhook.body)).toStrictEqual(webhook.body);
      const { events, issues } = toWebhookEvents(webhook.body);
      expect(issues).toEqual([]);
      expect(events.map((event) => event.name)).toEqual(webhook.meta.events);
      expect((await route(webhook.body)).map((event) => event.name)).toEqual(webhook.meta.events);
    },
  );

  it('name a user Meta shares no phone number of by user id, with their username', async () => {
    const event = await eventOf('messages/text-user-id-only.json');
    expect(event).toMatchObject({
      name: 'message.text',
      from: undefined,
      fromUserId: 'scrubbed-1',
    });
    expect(event.name === 'message.text' && event.user).toEqual({
      key: 'scrubbed-1',
      userId: 'scrubbed-1',
      parentUserId: undefined,
      phone: undefined,
      username: 'Test User 2',
      profileName: 'Test User',
    });
  });

  it('name a user with a phone number, a username and parent ids by user id first', async () => {
    const event = await eventOf('messages/text-parent-ids.json');
    expect(event.name === 'message.text' && event.user).toEqual({
      key: 'scrubbed-1',
      userId: 'scrubbed-1',
      parentUserId: 'scrubbed-2',
      phone: '15550001111',
      username: 'Test User 2',
      profileName: 'Test User',
    });
  });

  it('name the recipient of a delivered status from the status and its contact', async () => {
    const event = await eventOf('statuses/delivered-contacts.json');
    expect(event.name).toBe('status.delivered');
    expect(event.name === 'status.delivered' && event.contact).toMatchObject({
      wa_id: '15550001111',
      user_id: 'scrubbed-1',
    });
    expect(event.name === 'status.delivered' && event.user).toEqual({
      key: 'scrubbed-1',
      userId: 'scrubbed-1',
      parentUserId: 'scrubbed-2',
      phone: '15550001111',
      username: 'Test User 2',
      profileName: 'Test User',
    });
  });

  it('name the recipient of a failed status sent to a phone number by that number alone', async () => {
    const event = await eventOf('statuses/failed-phone-number.json');
    expect(event.name).toBe('status.failed');
    expect(event.name === 'status.failed' && event.contact).toBeUndefined();
    expect(event.name === 'status.failed' && event.user).toEqual({
      key: '15550001111',
      userId: undefined,
      parentUserId: undefined,
      phone: '15550001111',
      username: undefined,
      profileName: undefined,
    });
  });

  it('report a number change with the new and previous ids', async () => {
    const event = await eventOf('system/user-changed-number.json');
    expect(event.name === 'message.system' && event.identityChange).toEqual({
      type: 'user_changed_number',
      previous: { userId: 'scrubbed-1', parentUserId: 'scrubbed-2', phone: '15550001111' },
      current: { userId: 'scrubbed-3', parentUserId: 'scrubbed-4', phone: '15550001112' },
    });
    expect(event.name === 'message.system' && event.user?.key).toBe('scrubbed-1');
  });

  it('report a user id change without a phone number', async () => {
    const event = await eventOf('system/user-changed-user-id.json');
    expect(event.name === 'message.system' && event.identityChange).toEqual({
      type: 'user_changed_user_id',
      previous: { userId: 'scrubbed-1', parentUserId: undefined, phone: undefined },
      current: { userId: 'scrubbed-2', parentUserId: undefined, phone: undefined },
    });
  });

  it('read a business username approved after a revoke, and a deleted one', async () => {
    const approved = await eventOf('business-username/approved-after-revoke.json');
    expect(approved).toMatchObject({
      name: 'phone_number.username',
      username: 'scrubbed-1',
      status: 'approved',
      context: 'revoked',
      key: 'phone_number.username:200000000000001:15550000000:approved:scrubbed-1:1790000000',
    });
    const deleted = await eventOf('business-username/deleted.json');
    expect(deleted).toMatchObject({
      name: 'phone_number.username',
      username: undefined,
      status: 'deleted',
      context: undefined,
    });
  });
});

describe('the documented webhook loader', () => {
  const good = {
    meta: { source: 'A page', writtenOn: '2026-10-11', events: ['message.text'] },
    body: { object: 'whatsapp_business_account', entry: [] },
  };

  it('reads a file that names its page, its day and its events', () => {
    expect(parseDocumented(good, 'a.json')).toEqual({ file: 'a.json', ...good });
  });

  it('refuses a file without a page, a day, event names or a body, naming the file', () => {
    const broken =
      (meta: Record<string, unknown>, body: unknown = good.body) =>
      () =>
        parseDocumented({ meta: { ...good.meta, ...meta }, body }, 'b.json');
    expect(() => parseDocumented([], 'b.json')).toThrow('b.json: is not an object');
    expect(() => parseDocumented({ body: good.body }, 'b.json')).toThrow('meta is not an object');
    expect(broken({ source: ' ' })).toThrow('meta.source');
    expect(broken({ writtenOn: '11 Oct 2026' })).toThrow('meta.writtenOn');
    expect(broken({ events: [] })).toThrow('meta.events');
    expect(broken({ events: ['message.nope'] })).toThrow('meta.events');
    expect(broken({}, 'body')).toThrow('body is not an object');
  });

  it('finds nothing below a directory that does not exist', () => {
    expect(loadDocumented(join(DOCUMENTED_DIR, 'missing'))).toEqual([]);
  });
});
