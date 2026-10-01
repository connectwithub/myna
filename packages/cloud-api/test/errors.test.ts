import { describe, expect, it } from 'vitest';
import {
  AuthError,
  classifyMetaError,
  isKnownMetaErrorCode,
  MetaApiError,
  NetworkError,
  PermanentError,
  RateLimitError,
  RecipientError,
  TemplateError,
  TransientError,
} from '../src/index.js';

describe('classifyMetaError', () => {
  it.each([
    [190, 'auth', false],
    [10, 'auth', false],
    [130429, 'rate_limit', true],
    [131056, 'rate_limit', true],
    [80007, 'rate_limit', true],
    [132001, 'template', false],
    [132015, 'template', false],
    [131047, 'recipient', false],
    [131026, 'recipient', false],
    [131030, 'recipient', false],
    [131000, 'transient', true],
    [133004, 'transient', true],
    [100, 'permanent', false],
    [131042, 'permanent', false],
  ] as const)('code %i is %s (retryable: %s)', (code, category, retryable) => {
    expect(classifyMetaError({ code })).toEqual({ category, retryable });
  });

  it('does not retry rate limits that last hours', () => {
    expect(classifyMetaError({ code: 131048 })).toEqual({
      category: 'rate_limit',
      retryable: false,
    });
    expect(classifyMetaError({ code: 133016 })).toEqual({
      category: 'rate_limit',
      retryable: false,
    });
  });

  it('falls back to the HTTP status for unknown codes', () => {
    expect(classifyMetaError({ code: 999999, httpStatus: 401 }).category).toBe('auth');
    expect(classifyMetaError({ code: 999999, httpStatus: 403 }).category).toBe('auth');
    expect(classifyMetaError({ code: 999999, httpStatus: 429 }).category).toBe('rate_limit');
    expect(classifyMetaError({ code: 999999, httpStatus: 503 }).category).toBe('transient');
    expect(classifyMetaError({ code: 999999, httpStatus: 400 }).category).toBe('permanent');
  });

  it("uses Meta's is_transient hint when nothing else decides", () => {
    expect(classifyMetaError({ code: 999999, httpStatus: 400, isTransient: true })).toEqual({
      category: 'transient',
      retryable: true,
    });
  });

  it('refuses to retry an unknown code with no other signal', () => {
    expect(classifyMetaError({ code: 999999 })).toEqual({
      category: 'permanent',
      retryable: false,
    });
  });

  it('a known code wins over the HTTP status', () => {
    expect(classifyMetaError({ code: 131047, httpStatus: 500 }).category).toBe('recipient');
  });

  it('reports which codes it knows', () => {
    expect(isKnownMetaErrorCode(131047)).toBe(true);
    expect(isKnownMetaErrorCode(424242)).toBe(false);
  });
});

describe('MetaApiError.from', () => {
  it.each([
    [190, AuthError],
    [130429, RateLimitError],
    [132000, TemplateError],
    [131047, RecipientError],
    [131000, TransientError],
    [100, PermanentError],
  ] as const)('code %i builds %o', (code, Ctor) => {
    const error = MetaApiError.from({ code, message: 'x', httpStatus: 400 });
    expect(error).toBeInstanceOf(Ctor);
    expect(error).toBeInstanceOf(MetaApiError);
    expect(error.name).toBe(Ctor.name);
  });

  it('keeps every field Meta sent', () => {
    const body = {
      message: 'Invalid parameter',
      code: 100,
      error_subcode: 33,
      fbtrace_id: 'trace',
    };
    const error = MetaApiError.from({
      code: 100,
      subcode: 33,
      message: 'Invalid parameter',
      httpStatus: 400,
      details: 'to: bad',
      fbtraceId: 'trace',
      body,
    });
    expect(error).toMatchObject({
      code: 100,
      subcode: 33,
      httpStatus: 400,
      details: 'to: bad',
      fbtraceId: 'trace',
      category: 'permanent',
      retryable: false,
      body,
    });
    expect(error.message).toBe('Invalid parameter (Meta error 100/33)');
  });
});

describe('NetworkError', () => {
  it('is retryable only when delivery is known not to have happened', () => {
    expect(new NetworkError('x', { deliveryUnknown: false }).retryable).toBe(true);
    expect(new NetworkError('x', { deliveryUnknown: true }).retryable).toBe(false);
  });

  it('carries the status of a non-Meta response, and none when nothing answered', () => {
    expect(new NetworkError('x', { deliveryUnknown: true, httpStatus: 502 }).httpStatus).toBe(502);
    expect(new NetworkError('x', { deliveryUnknown: true }).httpStatus).toBeUndefined();
  });
});
