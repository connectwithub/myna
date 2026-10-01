import { describe, expect, it } from 'vitest';
import { parseRecordedWebhook, recordedWebhookProblem } from '../src/simulator/recorded.js';

const BODY = { object: 'whatsapp_business_account', entry: [] };
const VALID = {
  meta: {
    recordedOn: '2026-10-01',
    receivedAt: '2026-10-01T12:00:00.000Z',
    graphVersion: 'v25.0',
    events: ['message.text', 'status.sent'],
    nonAsciiEscaped: true,
  },
  body: BODY,
};

describe('recordedWebhookProblem', () => {
  it('accepts a recording with every meta field, or only the day', () => {
    expect(recordedWebhookProblem(VALID)).toBeUndefined();
    expect(
      recordedWebhookProblem({ meta: { recordedOn: '2026-10-01' }, body: BODY }),
    ).toBeUndefined();
  });

  it('keeps fields it does not know', () => {
    expect(
      recordedWebhookProblem({ ...VALID, meta: { ...VALID.meta, note: 'x' }, extra: 1 }),
    ).toBeUndefined();
  });

  it.each([
    ['not an object', 'x', 'expected an object'],
    ['without meta', { body: BODY }, 'meta:'],
    ['without the day', { meta: {}, body: BODY }, 'meta.recordedOn'],
    [
      'with a day in another format',
      { meta: { recordedOn: '01/10/2026' }, body: BODY },
      'meta.recordedOn',
    ],
    [
      'with an unreadable receivedAt',
      { meta: { ...VALID.meta, receivedAt: 'later' }, body: BODY },
      'meta.receivedAt',
    ],
    [
      'with a bad graph version',
      { meta: { ...VALID.meta, graphVersion: '25' }, body: BODY },
      'meta.graphVersion',
    ],
    [
      'with events that are not a list',
      { meta: { ...VALID.meta, events: 'x' }, body: BODY },
      'meta.events',
    ],
    [
      'with an unknown event name',
      { meta: { ...VALID.meta, events: ['message.text', 'nope'] }, body: BODY },
      'meta.events[1]',
    ],
    [
      'with a non-boolean escape flag',
      { meta: { ...VALID.meta, nonAsciiEscaped: 'yes' }, body: BODY },
      'meta.nonAsciiEscaped',
    ],
    ['without a body', { meta: VALID.meta }, 'body:'],
    ['with a body that is an array', { meta: VALID.meta, body: [] }, 'body:'],
    ['with a body without object', { meta: VALID.meta, body: { entry: [] } }, 'body.object'],
    ['with a body without entries', { meta: VALID.meta, body: { object: 'x' } }, 'body.entry'],
  ])('names the problem with a recording %s', (_name, value, problem) => {
    expect(recordedWebhookProblem(value)).toContain(problem);
  });
});

describe('parseRecordedWebhook', () => {
  it('returns a valid recording', () => {
    expect(parseRecordedWebhook(VALID, 'a.json')).toBe(VALID);
  });

  it('throws naming the source and the field, never the value', () => {
    const secret = 'private-value-12345';
    expect(() =>
      parseRecordedWebhook({ meta: { recordedOn: secret }, body: BODY }, 'replies/b.json'),
    ).toThrow('replies/b.json is not a recorded webhook: meta.recordedOn');
    try {
      parseRecordedWebhook({ meta: { recordedOn: secret }, body: BODY }, 'b.json');
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });
});
