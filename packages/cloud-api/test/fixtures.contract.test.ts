import { describe, expect, it } from 'vitest';
import {
  AuthError,
  classifyMetaError,
  type ErrorCategory,
  type MetaApiError,
  MetaErrorResponseSchema,
  PermanentError,
  RateLimitError,
  RecipientError,
  TemplateError,
  TransientError,
} from '../src/index.js';
import { loadFixtures } from './support/fixtures.js';

// Recorded error responses, from any resource: each must parse as Meta's error
// body, keep every field, and classify as the error class its meta names.
// Fixtures are written by `MYNA_RECORD=1 pnpm test:live`; with none, this passes.
const fixtures = loadFixtures().filter(
  (fixture) => fixture.meta.schema === 'MetaErrorResponseSchema',
);

/** The category each error class stands for. */
const CATEGORIES: ReadonlyMap<string, ErrorCategory> = new Map(
  (
    [
      [AuthError, 'auth'],
      [RateLimitError, 'rate_limit'],
      [TemplateError, 'template'],
      [RecipientError, 'recipient'],
      [TransientError, 'transient'],
      [PermanentError, 'permanent'],
    ] as ReadonlyArray<[typeof MetaApiError, ErrorCategory]>
  ).map(([errorClass, category]) => [errorClass.name, category]),
);

describe('recorded error responses', () => {
  it('are failures that name the error class they stand for', () => {
    for (const fixture of fixtures) {
      expect(fixture.status, fixture.file).toBeGreaterThanOrEqual(400);
      expect([...CATEGORIES.keys()], fixture.file).toContain(fixture.meta.errorClass);
    }
  });

  it('parse as a Meta error body and round-trip unchanged', () => {
    for (const fixture of fixtures) {
      const result = MetaErrorResponseSchema.safeParse(fixture.body);
      expect(result.error?.issues, fixture.file).toBeUndefined();
      expect(result.data, fixture.file).toEqual(fixture.body);
    }
  });

  it('classify as the error class their meta names', () => {
    for (const fixture of fixtures) {
      const { error } = MetaErrorResponseSchema.parse(fixture.body);
      const { category } = classifyMetaError({ code: error.code, httpStatus: fixture.status });
      expect(category, fixture.file).toBe(CATEGORIES.get(fixture.meta.errorClass ?? ''));
    }
  });
});
