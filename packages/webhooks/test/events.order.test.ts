import { describe, expect, it } from 'vitest';
import { toWebhookEvents } from '../src/index.js';

// The order of events within a payload, what an invalid item costs, and that
// splitting never throws, whatever it is given.

const WABA = '200000000000001';
const USER = '15550001111';
const METADATA = { display_phone_number: '15550000000', phone_number_id: '100000000000001' };
const TIME = '1790000000';

const text = (id: string) => ({
  from: USER,
  id,
  timestamp: TIME,
  type: 'text',
  text: { body: id },
});
const status = (id: string, value: string) => ({
  id,
  status: value,
  timestamp: TIME,
  recipient_id: USER,
});
const messagesChange = (value: Record<string, unknown>) => ({
  field: 'messages',
  value: { messaging_product: 'whatsapp', metadata: METADATA, ...value },
});
const accountChange = (event: string) => ({ field: 'account_update', value: { event } });
const payload = (...entries: ReadonlyArray<Array<{ field: string; value: unknown }>>) => ({
  object: 'whatsapp_business_account',
  entry: entries.map((changes, index) => ({ id: `${WABA}${index}`, time: 1790000500, changes })),
});

/** The names and keys of a payload's events, in order. */
const summary = (body: unknown) =>
  toWebhookEvents(body).events.map((event) => `${event.name} ${event.key ?? '-'}`);

describe('the order of events', () => {
  it('puts messages first, then statuses, then errors, whatever order the JSON lists them', () => {
    const body = payload([
      messagesChange({
        errors: [{ code: 131000 }],
        statuses: [status('wamid.s1', 'sent'), status('wamid.s2', 'read')],
        messages: [text('wamid.m1'), text('wamid.m2')],
      }),
    ]);
    expect(summary(body)).toEqual([
      'message.text message:wamid.m1',
      'message.text message:wamid.m2',
      'status.sent status:wamid.s1:sent',
      'status.read status:wamid.s2:read',
      'platform.error -',
    ]);
  });

  it('keeps the order of an array inside each group', () => {
    const body = payload([
      messagesChange({ messages: [text('wamid.c'), text('wamid.a'), text('wamid.b')] }),
    ]);
    expect(summary(body)).toEqual([
      'message.text message:wamid.c',
      'message.text message:wamid.a',
      'message.text message:wamid.b',
    ]);
  });

  it('keeps the order of two changes in one entry', () => {
    const body = payload([
      accountChange('ACCOUNT_VIOLATION'),
      messagesChange({ messages: [text('wamid.m1')] }),
      accountChange('ACCOUNT_RESTRICTION'),
    ]);
    expect(summary(body)).toEqual([
      `account.update account.update:${WABA}0:ACCOUNT_VIOLATION:1790000500`,
      'message.text message:wamid.m1',
      `account.update account.update:${WABA}0:ACCOUNT_RESTRICTION:1790000500`,
    ]);
  });

  it('goes through two entries in order, each with its own changes', () => {
    const body = payload(
      [
        messagesChange({ messages: [text('wamid.a1')], statuses: [status('wamid.s1', 'sent')] }),
        messagesChange({ errors: [{ code: 130429 }] }),
      ],
      [
        messagesChange({ statuses: [status('wamid.s2', 'delivered')] }),
        messagesChange({ messages: [text('wamid.b1')], errors: [{ code: 131000 }] }),
      ],
    );
    const { events } = toWebhookEvents(body);
    expect(events.map((event) => [event.wabaId, event.name])).toEqual([
      [`${WABA}0`, 'message.text'],
      [`${WABA}0`, 'status.sent'],
      [`${WABA}0`, 'platform.error'],
      [`${WABA}1`, 'status.delivered'],
      [`${WABA}1`, 'message.text'],
      [`${WABA}1`, 'platform.error'],
    ]);
  });

  it('makes no event for an array of an unknown name next to known ones', () => {
    const body = payload([
      messagesChange({ messages: [text('wamid.m1')], future_list: [{ id: 'x' }] }),
    ]);
    expect(summary(body)).toEqual(['message.text message:wamid.m1']);
    expect(toWebhookEvents(body).issues).toEqual([]);
  });

  it('gives the same events for the same payload every time', () => {
    const body = payload([
      messagesChange({ messages: [text('wamid.m1')], statuses: [status('wamid.s1', 'sent')] }),
    ]);
    expect(toWebhookEvents(body)).toEqual(toWebhookEvents(body));
  });
});

describe('invalid items', () => {
  const at = ['entry', 0, 'changes', 0, 'value'];

  it('yields every other event and one issue for a message without an id', () => {
    const { id: _id, ...broken } = text('wamid.m2');
    const body = payload([
      messagesChange({
        messages: [text('wamid.m1'), broken, text('wamid.m3')],
        statuses: [status('wamid.s1', 'sent')],
        errors: [{ code: 131000 }],
      }),
    ]);
    const { events, issues } = toWebhookEvents(body);
    expect(events.map((event) => event.name)).toEqual([
      'message.text',
      'message.text',
      'status.sent',
      'platform.error',
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toEqual([...at, 'messages', 1, 'id']);
  });

  it('reports a documented type with a broken body at the broken field, not as unknown', () => {
    const body = payload([
      messagesChange({ messages: [{ from: USER, id: 'wamid.m1', timestamp: TIME, type: 'text' }] }),
    ]);
    const { events, issues } = toWebhookEvents(body);
    expect(events).toEqual([]);
    expect(issues.map((issue) => issue.path)).toEqual([[...at, 'messages', 0, 'text']]);
  });

  it('reports a status without a recipient and an error without a code, each at its path', () => {
    const { recipient_id: _recipient, ...brokenStatus } = status('wamid.s1', 'sent');
    const body = payload([
      messagesChange({
        statuses: [brokenStatus, status('wamid.s2', 'read')],
        errors: [{ title: 'No code' }, { code: 131000 }],
      }),
    ]);
    const { events, issues } = toWebhookEvents(body);
    expect(events.map((event) => event.name)).toEqual(['status.read', 'platform.error']);
    expect(issues.map((issue) => issue.path)).toEqual([
      [...at, 'statuses', 0, 'recipient_id'],
      [...at, 'errors', 0, 'code'],
    ]);
  });

  it('reports a field update missing its event and still reads the next change', () => {
    const body = payload([
      { field: 'account_update', value: { violation_info: {} } },
      messagesChange({ messages: [text('wamid.m1')] }),
    ]);
    const { events, issues } = toWebhookEvents(body);
    expect(events.map((event) => event.name)).toEqual(['message.text']);
    expect(issues.map((issue) => issue.path)).toEqual([
      ['entry', 0, 'changes', 0, 'value', 'event'],
    ]);
  });

  it('reads the entries after an invalid one', () => {
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        { id: WABA, changes: 'not an array' },
        { id: WABA, changes: [messagesChange({ messages: [text('wamid.m1')] })] },
      ],
    };
    const { events, issues } = toWebhookEvents(body);
    expect(events.map((event) => event.name)).toEqual(['message.text']);
    expect(issues.map((issue) => issue.path)).toEqual([['entry', 0, 'changes']]);
  });
});

describe('splitting arbitrary input', () => {
  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', []],
    ['an empty object', {}],
    ['a string entry', { entry: 'x' }],
    ['a null entry', { entry: [null] }],
    ['an empty change', { entry: [{ changes: [{}] }] }],
    ['a number', 7],
    [
      'a change without a value',
      { object: 'x', entry: [{ id: 'a', changes: [{ field: 'messages' }] }] },
    ],
  ])('returns events and issues for %s', (_title, value) => {
    const result = toWebhookEvents(value);
    expect(Array.isArray(result.events)).toBe(true);
    expect(Array.isArray(result.issues)).toBe(true);
  });

  it('never throws on generated JSON, including values shaped like real payloads', () => {
    let seed = 20261001;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const keys = [
      'object',
      'entry',
      'id',
      'time',
      'changes',
      'field',
      'value',
      'metadata',
      'contacts',
      'messages',
      'statuses',
      'errors',
      'type',
      'text',
      'body',
      'from',
      'timestamp',
      'status',
      'recipient_id',
      'code',
      'interactive',
      'nfm_reply',
      'response_json',
      'event',
      'message_template_id',
      'user_preferences',
      'context',
      'referral',
      'reaction',
      'emoji',
    ];
    const leaves = [
      null,
      true,
      0,
      -1,
      1790000000,
      '',
      'x',
      'messages',
      'text',
      'sent',
      'interactive',
      'nfm_reply',
      '1790000000',
      '{"a":1}',
      'user_preferences',
      'account_update',
      'messaging_product',
    ];
    const generate = (depth: number): unknown => {
      const roll = next();
      if (depth <= 0 || roll < 0.3) return leaves[Math.floor(next() * leaves.length)];
      if (roll < 0.55)
        return Array.from({ length: Math.floor(next() * 3) }, () => generate(depth - 1));
      const entries = Array.from({ length: Math.floor(next() * 5) }, () => [
        keys[Math.floor(next() * keys.length)] as string,
        generate(depth - 1),
      ]);
      return Object.fromEntries(entries);
    };
    for (let round = 0; round < 500; round += 1) {
      const result = toWebhookEvents(generate(7));
      expect(Array.isArray(result.events)).toBe(true);
      expect(result.issues.every((issue) => Array.isArray(issue.path))).toBe(true);
    }
  });
});
