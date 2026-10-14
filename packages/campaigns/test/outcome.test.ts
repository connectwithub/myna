import {
  MetaApiError,
  NetworkError,
  TemplateError,
  UnexpectedResponseError,
  ValidationError,
} from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { classifyOutcome, DEFAULT_CODE_ACTIONS, type SendAction } from '../src/index.js';

/** A Meta error as the client throws it for a rejected send. */
function metaError(
  code: number,
  extra: { subcode?: number; httpStatus?: number; retryAfterMs?: number } = {},
): MetaApiError {
  return MetaApiError.from({
    code,
    message: `(#${code}) Simulated error`,
    httpStatus: extra.httpStatus ?? 400,
    subcode: extra.subcode,
    fbtraceId: 'trace-1',
    retryAfterMs: extra.retryAfterMs,
    body: {
      code,
      message: `(#${code}) Simulated error`,
      ...(extra.subcode === undefined ? {} : { error_subcode: extra.subcode }),
    },
  });
}

function parseKey(key: string): { code: number; subcode?: number } {
  const [code, subcode] = key.split('/').map(Number);
  return subcode === undefined ? { code: code as number } : { code: code as number, subcode };
}

describe('classifyOutcome', () => {
  describe('the default code table', () => {
    const rows = Object.entries(DEFAULT_CODE_ACTIONS);

    it('has a row for every code with its own action', () => {
      expect(rows.length).toBeGreaterThan(20);
    });

    it.each(rows)('maps %s to %s', (key, action) => {
      const { code, subcode } = parseKey(key);
      const decision = classifyOutcome(metaError(code, subcode === undefined ? {} : { subcode }));
      expect(decision.action).toBe(action);
      expect(decision.code).toBe(code);
      if (subcode !== undefined) expect(decision.subcode).toBe(subcode);
    });
  });

  describe('category fallbacks for codes without their own action', () => {
    const rows: Array<[string, MetaApiError, SendAction, boolean]> = [
      [
        'an unknown code answered 401 (auth)',
        metaError(999_001, { httpStatus: 401 }),
        'halt-run',
        false,
      ],
      [
        'an unknown code answered 429 (rate_limit)',
        metaError(999_002, { httpStatus: 429 }),
        'retry',
        false,
      ],
      [
        'an unknown template code (template)',
        new TemplateError(
          { code: 132_999, message: 'Template problem', httpStatus: 400 },
          { category: 'template', retryable: false },
        ),
        'halt-run',
        false,
      ],
      ['131026 (recipient)', metaError(131_026), 'fail-recipient', false],
      [
        "131030 (recipient, not on a test number's list)",
        metaError(131_030),
        'fail-recipient',
        false,
      ],
      ['131047 (recipient)', metaError(131_047), 'fail-recipient', false],
      ['131049 (recipient)', metaError(131_049), 'fail-recipient', false],
      ['131050 (recipient)', metaError(131_050), 'fail-recipient', false],
      [
        '131062 (recipient, an authentication template sent by user id)',
        metaError(131_062),
        'fail-recipient',
        false,
      ],
      ['131000 (transient)', metaError(131_000, { httpStatus: 500 }), 'retry', false],
      ['133004 (transient)', metaError(133_004, { httpStatus: 503 }), 'retry', false],
      ['131009 (permanent)', metaError(131_009), 'fail-recipient', true],
      ['an unknown code answered 400 (permanent)', metaError(999_003), 'fail-recipient', true],
    ];

    it.each(rows)('%s gives %s', (_name, error, action, breaker) => {
      const decision = classifyOutcome(error);
      expect(decision).toMatchObject({ action, breaker, category: error.category });
    });
  });

  it('keeps 131030 and 131062 out of the code table, so they follow the recipient category', () => {
    for (const code of [131_030, 131_062]) {
      expect(Object.keys(DEFAULT_CODE_ACTIONS)).not.toContain(String(code));
      expect(classifyOutcome(metaError(code))).toMatchObject({
        action: 'fail-recipient',
        breaker: false,
        category: 'recipient',
        code,
      });
    }
  });

  it('counts only template and permanent failures, and invalid values, toward the breaker', () => {
    expect(classifyOutcome(metaError(132_012)).breaker).toBe(true);
    expect(classifyOutcome(metaError(132_005)).breaker).toBe(true);
    expect(classifyOutcome(metaError(131_008)).breaker).toBe(true);
    expect(classifyOutcome(new ValidationError('bad', [])).breaker).toBe(true);
    expect(classifyOutcome(metaError(131_026)).breaker).toBe(false);
    expect(classifyOutcome(metaError(131_000)).breaker).toBe(false);
    expect(classifyOutcome(metaError(132_015)).breaker).toBe(false);
    expect(classifyOutcome(metaError(130_429)).breaker).toBe(false);
  });

  it.each([
    ['a dropped connection', new NetworkError('lost', { deliveryUnknown: true })],
    ['a gateway page', new NetworkError('502', { deliveryUnknown: true, httpStatus: 502 })],
    [
      'an answer without a message id',
      new UnexpectedResponseError('odd', { httpStatus: 200, responseBody: {} }),
    ],
    ['a plain Error', new Error('boom')],
    ['a TypeError', new TypeError('fetch failed')],
    ['a string', 'boom'],
    ['undefined', undefined],
    ['an error with a numeric code', Object.assign(new Error('odd'), { code: 131_026 })],
  ])('gives delivery-unknown for %s', (_name, error) => {
    expect(classifyOutcome(error)).toEqual({ action: 'delivery-unknown', breaker: false });
  });

  it('retries a network error that never reached Meta', () => {
    expect(classifyOutcome(new NetworkError('refused', { deliveryUnknown: false }))).toEqual({
      action: 'retry',
      breaker: false,
    });
  });

  it('fails the recipient on a ValidationError', () => {
    expect(classifyOutcome(new ValidationError('bad values', []))).toEqual({
      action: 'fail-recipient',
      breaker: true,
    });
  });

  it('classifies a webhook error object by its code', () => {
    expect(classifyOutcome({ code: 132_015, title: 'Template paused' })).toEqual({
      action: 'halt-run',
      code: 132_015,
      category: 'template',
      breaker: false,
    });
    expect(classifyOutcome({ code: 131_049, title: 'Not delivered' })).toMatchObject({
      action: 'fail-recipient',
      category: 'recipient',
    });
    expect(classifyOutcome({ code: 100, error_subcode: 33 })).toMatchObject({
      action: 'halt-run',
      subcode: 33,
    });
    expect(classifyOutcome({ code: 'x' })).toMatchObject({ action: 'delivery-unknown' });
  });

  it('lets actions override one code and leaves the others alone', () => {
    const actions = { 131026: 'retry' } as const;
    expect(classifyOutcome(metaError(131_026), { actions }).action).toBe('retry');
    expect(classifyOutcome(metaError(131_047), { actions }).action).toBe('fail-recipient');
    expect(classifyOutcome(metaError(131_026)).action).toBe('fail-recipient');
  });

  it('prefers a code-and-subcode action over a code action', () => {
    expect(classifyOutcome(metaError(100, { subcode: 33 })).action).toBe('halt-run');
    expect(classifyOutcome(metaError(100)).action).toBe('fail-recipient');
    expect(
      classifyOutcome(metaError(100, { subcode: 33 }), { actions: { 100: 'retry' } }).action,
    ).toBe('halt-run');
    expect(
      classifyOutcome(metaError(100, { subcode: 33 }), { actions: { '100/33': 'fail-recipient' } }),
    ).toMatchObject({ action: 'fail-recipient', breaker: true });
    expect(
      classifyOutcome(metaError(100, { subcode: 7 }), { actions: { 100: 'retry' } }).action,
    ).toBe('retry');
  });

  it('recomputes the breaker for an overridden action', () => {
    expect(
      classifyOutcome(metaError(132_015), { actions: { 132015: 'fail-recipient' } }),
    ).toMatchObject({ action: 'fail-recipient', breaker: true });
    expect(
      classifyOutcome(metaError(131_000), { actions: { 131000: 'fail-recipient' } }),
    ).toMatchObject({ action: 'fail-recipient', breaker: false });
  });

  it('copies retryAfterMs from the error', () => {
    expect(classifyOutcome(metaError(130_429, { httpStatus: 429, retryAfterMs: 2000 }))).toEqual({
      action: 'pause-for-limit',
      code: 130_429,
      category: 'rate_limit',
      retryAfterMs: 2000,
      breaker: false,
    });
    expect(classifyOutcome(metaError(131_000, { retryAfterMs: 0 })).retryAfterMs).toBe(0);
    expect(classifyOutcome(metaError(131_000)).retryAfterMs).toBeUndefined();
  });

  it('halts on auth errors, template pausing and long rate limits', () => {
    for (const code of [0, 3, 10, 190, 131_005, 132_015, 132_016, 131_048, 133_016]) {
      expect(classifyOutcome(metaError(code)).action, String(code)).toBe('halt-run');
    }
  });
});
