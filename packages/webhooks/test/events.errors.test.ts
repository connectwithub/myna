import type { WebhookError } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { classifyWebhookError } from '../src/events/errors.js';

describe('classifyWebhookError', () => {
  it('carries Meta’s fields, takes details from error_data and keeps the error as raw', () => {
    const wire: WebhookError = {
      code: 131047,
      title: 'Re-engagement message',
      message: 'Re-engagement message',
      error_data: { details: 'More than 24 hours have passed since the customer replied.' },
      href: 'https://example.invalid/errors',
    };
    const classified = classifyWebhookError(wire);
    expect(classified).toEqual({
      code: 131047,
      title: 'Re-engagement message',
      message: 'Re-engagement message',
      details: 'More than 24 hours have passed since the customer replied.',
      category: 'recipient',
      retryable: false,
      raw: wire,
    });
    expect(classified.raw).toBe(wire);
  });

  it('gives title, message and details undefined, with the keys present, for a bare code', () => {
    const classified = classifyWebhookError({ code: 131026 });
    expect(Object.keys(classified).sort()).toEqual(
      ['category', 'code', 'details', 'message', 'raw', 'retryable', 'title'].sort(),
    );
    expect(classified.title).toBeUndefined();
    expect(classified.message).toBeUndefined();
    expect(classified.details).toBeUndefined();
  });

  it('gives details undefined when error_data has none', () => {
    expect(classifyWebhookError({ code: 131000, error_data: {} }).details).toBeUndefined();
  });

  it.each([
    [190, 'auth', false],
    [130429, 'rate_limit', true],
    [132001, 'template', false],
    [131047, 'recipient', false],
    [131000, 'transient', true],
    [131031, 'permanent', false],
    [999999, 'permanent', false],
  ])('puts code %i in category %s, retryable %s', (code, category, retryable) => {
    expect(classifyWebhookError({ code })).toMatchObject({ code, category, retryable });
  });

  it('does not offer to retry a rate limit that lasts hours', () => {
    expect(classifyWebhookError({ code: 131048 })).toMatchObject({
      category: 'rate_limit',
      retryable: false,
    });
  });

  it('classifies on the code alone', () => {
    const quiet = classifyWebhookError({ code: 131047 });
    const loud = classifyWebhookError({
      code: 131047,
      title: 'Temporarily unavailable',
      message: 'Try again later',
      error_data: { details: 'service unavailable' },
    });
    expect(loud.category).toBe(quiet.category);
    expect(loud.retryable).toBe(quiet.retryable);
  });

  it('keeps fields Meta adds later on the raw error and leaves the input unchanged', () => {
    const wire = Object.freeze({
      code: 131051,
      error_data: Object.freeze({ details: 'Unsupported', future_detail: 1 }),
      future_field: 'kept',
    });
    const classified = classifyWebhookError(wire);
    expect(classified.raw).toEqual({
      code: 131051,
      error_data: { details: 'Unsupported', future_detail: 1 },
      future_field: 'kept',
    });
    expect(classified.details).toBe('Unsupported');
  });
});
