import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type CreateTemplateInput,
  CreateTemplateRequestSchema,
  classifyMetaError,
  type EditTemplateInput,
  EditTemplateRequestSchema,
  isKnownMetaErrorCode,
  META_ERROR_CODES,
  type MetaErrorCodeInfo,
} from '../src/index.js';
import * as TemplateSchemas from '../src/schemas/templates.js';

/** Every code below this bound is checked against the classifier; Meta's codes stay under it. */
const SCAN_LIMIT = 1_000_000;

describe('META_ERROR_CODES', () => {
  it('lists every code the classifier knows, and only those', () => {
    const known: number[] = [];
    for (let code = 0; code < SCAN_LIMIT; code += 1) {
      if (isKnownMetaErrorCode(code)) known.push(code);
    }
    expect(META_ERROR_CODES.map((entry) => entry.code)).toEqual(known);
  });

  it('is in ascending code order without duplicates', () => {
    const codes = META_ERROR_CODES.map((entry) => entry.code);
    expect(codes).toEqual([...codes].sort((a, b) => a - b));
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('gives each code the category and retry advice of classifyMetaError', () => {
    for (const entry of META_ERROR_CODES) {
      expect(isKnownMetaErrorCode(entry.code)).toBe(true);
      expect({ category: entry.category, retryable: entry.retryable }).toEqual(
        classifyMetaError({ code: entry.code }),
      );
    }
  });

  it('marks the rate limits that last hours as not retryable', () => {
    const byCode = new Map(META_ERROR_CODES.map((entry) => [entry.code, entry]));
    expect(byCode.get(131048)).toEqual({ code: 131048, category: 'rate_limit', retryable: false });
    expect(byCode.get(133016)).toEqual({ code: 133016, category: 'rate_limit', retryable: false });
    expect(byCode.get(130429)).toEqual({ code: 130429, category: 'rate_limit', retryable: true });
  });

  it('lists the refusal of a business-scoped user id as a recipient error, not retryable', () => {
    const entry = META_ERROR_CODES.find(({ code }) => code === 131062);
    expect(entry).toEqual({ code: 131062, category: 'recipient', retryable: false });
  });

  it('covers all six categories', () => {
    expect(new Set(META_ERROR_CODES.map((entry) => entry.category))).toEqual(
      new Set(['auth', 'rate_limit', 'template', 'recipient', 'transient', 'permanent']),
    );
  });

  it('cannot be changed by a caller', () => {
    expect(Object.isFrozen(META_ERROR_CODES)).toBe(true);
    for (const entry of META_ERROR_CODES) expect(Object.isFrozen(entry)).toBe(true);
    expectTypeOf(META_ERROR_CODES).toEqualTypeOf<ReadonlyArray<MetaErrorCodeInfo>>();
  });
});

describe('template request schemas', () => {
  it('are the schemas the template helpers validate with', () => {
    expect(CreateTemplateRequestSchema).toBe(TemplateSchemas.CreateTemplateRequestSchema);
    expect(EditTemplateRequestSchema).toBe(TemplateSchemas.EditTemplateRequestSchema);
  });

  it('describe the inputs of create and edit', () => {
    const create: CreateTemplateInput = {
      name: 'order_update',
      language: 'en_US',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Your order {{1}} has shipped.' }],
    };
    expect(CreateTemplateRequestSchema.parse(create)).toMatchObject(create);

    const edit: EditTemplateInput = {
      components: [{ type: 'BODY', text: 'Order {{1}} is on its way.' }],
    };
    expect(EditTemplateRequestSchema.parse(edit)).toMatchObject(edit);
  });

  it('keep fields Myna does not name, as Meta accepts them', () => {
    const parsed = CreateTemplateRequestSchema.parse({
      name: 'order_update',
      language: 'en_US',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Shipped.' }],
      message_send_ttl_seconds: 600,
    });
    expect(parsed).toHaveProperty('message_send_ttl_seconds', 600);
  });

  it('reject a template without its required fields', () => {
    expect(CreateTemplateRequestSchema.safeParse({ name: 'x' }).success).toBe(false);
    expect(EditTemplateRequestSchema.safeParse({}).success).toBe(false);
  });
});
