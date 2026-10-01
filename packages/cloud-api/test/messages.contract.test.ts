import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { SuccessResponseSchema } from '../src/schemas/common.js';
import { SendMessageResponseSchema } from '../src/schemas/messages.js';
import { type FakeGraphApi, startFakeGraphApi } from '../src/testing/index.js';
import { type LoadedFixture, loadFixtures } from './support/fixtures.js';

// Recorded Meta responses for the messages edge, checked against the schemas and
// against the fake. Fixtures are written by `MYNA_RECORD=1 pnpm test:live`.
const fixtures = loadFixtures().filter((fixture) => fixture.file.startsWith('messages/'));

/** Schemas a messages fixture may name in its `meta.schema`. */
const SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  SendMessageResponseSchema,
  SuccessResponseSchema,
};

/** A request body for the call each fixture recorded, keyed by method, endpoint and schema. */
const REQUESTS: Readonly<Record<string, Record<string, unknown>>> = {
  'POST /{phone-number-id}/messages SendMessageResponseSchema': {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: '15550001111',
    type: 'text',
    text: { body: 'Contract check' },
  },
  'POST /{phone-number-id}/messages SuccessResponseSchema': {
    messaging_product: 'whatsapp',
    status: 'read',
    message_id: 'wamid.contract',
  },
};

function schemaOf(fixture: LoadedFixture): z.ZodType {
  const schema = SCHEMAS[fixture.meta.schema];
  if (!schema) throw new Error(`${fixture.file} names an unknown schema ${fixture.meta.schema}`);
  return schema;
}

describe('recorded messages responses', () => {
  let graph: FakeGraphApi;

  beforeAll(async () => {
    graph = await startFakeGraphApi();
  });
  afterAll(() => graph.close());

  it('parse with the schema their meta names and round-trip unchanged', () => {
    for (const fixture of fixtures) {
      const result = schemaOf(fixture).safeParse(fixture.body);
      expect(result.error?.issues, fixture.file).toBeUndefined();
      expect(result.data, fixture.file).toEqual(fixture.body);
    }
  });

  it("match the fake's answer to the same call in status and top-level keys", async () => {
    for (const fixture of fixtures) {
      const key = `${fixture.meta.method} ${fixture.meta.endpoint} ${fixture.meta.schema}`;
      const request = REQUESTS[key];
      if (!request) throw new Error(`${fixture.file}: no request for ${key}`);

      graph.reset();
      const path = fixture.meta.endpoint.replace('{phone-number-id}', graph.phoneNumberId);
      const response = await fetch(`${graph.baseUrl}/${fixture.meta.graphVersion}${path}`, {
        method: fixture.meta.method,
        headers: {
          authorization: `Bearer ${graph.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(request),
      });
      const answer: unknown = await response.json();

      expect(response.status, fixture.file).toBe(fixture.status);
      expect(schemaOf(fixture).safeParse(answer).success, fixture.file).toBe(true);
      expect(Object.keys(answer as object).sort(), fixture.file).toEqual(
        Object.keys(fixture.body as object).sort(),
      );
    }
  });
});
