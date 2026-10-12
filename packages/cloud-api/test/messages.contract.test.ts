import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SuccessResponseSchema } from '../src/schemas/common.js';
import { OutboundMessageSchema, SendMessageResponseSchema } from '../src/schemas/messages.js';
import { type FakeGraphApi, startFakeGraphApi } from '../src/testing/index.js';
import {
  FIXTURES_DIR,
  type LoadedFixture,
  listFixtureFiles,
  loadFixtures,
} from './support/fixtures.js';
import { PLACEHOLDERS, scrub } from './support/scrub.js';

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

// Shapes written from Meta's documentation rather than recorded from a call, for
// what a test number cannot be made to answer. They sit apart from the recorded
// fixtures, with the date they were written and the page they come from in place
// of `recordedOn`, and hold only the scrubber's placeholders.

/** `packages/cloud-api/test/documented/`. */
const DOCUMENTED_DIR = fileURLToPath(new URL('./documented/', import.meta.url));

const DocumentedSchema = z.strictObject({
  meta: z.strictObject({
    /** The documentation page and the day it was last updated. */
    source: z.string().min(1),
    /** Day the fixture was written, `YYYY-MM-DD`. */
    writtenOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /** Graph path with placeholders, e.g. `/{phone-number-id}/messages`. */
    endpoint: z.string().startsWith('/'),
    /** Name of the exported schema the body parses with. */
    schema: z.string().min(1),
  }),
  /** The request body the response answers. */
  request: z.record(z.string(), z.unknown()),
  status: z.number().int(),
  body: z.unknown(),
});

interface DocumentedFixture extends z.output<typeof DocumentedSchema> {
  /** Path below the documented directory, e.g. `messages/send-to-user-id.json`. */
  file: string;
}

/** Read and check every documented fixture below `root`. A malformed file throws, naming the file. */
function loadDocumented(root: string = DOCUMENTED_DIR): DocumentedFixture[] {
  return listFixtureFiles(root).map((file) => {
    const result = DocumentedSchema.safeParse(JSON.parse(readFileSync(join(root, file), 'utf8')));
    if (!result.success) {
      throw new Error(`Documented fixture ${file} is malformed: ${z.prettifyError(result.error)}`);
    }
    return { ...result.data, file };
  });
}

describe('documented messages responses', () => {
  const documented = loadDocumented().filter((fixture) => fixture.file.startsWith('messages/'));
  const byName = (name: string): DocumentedFixture => {
    const fixture = documented.find((f) => f.file === `messages/${name}.json`);
    if (!fixture) throw new Error(`no documented fixture messages/${name}.json`);
    return fixture;
  };
  const USER_ID = PLACEHOLDERS.userId(1);
  const PHONE = PLACEHOLDERS.phoneNumber(1);

  let graph: FakeGraphApi;
  beforeAll(async () => {
    graph = await startFakeGraphApi();
  });
  afterAll(() => graph.close());

  /** POST a documented request to the fake, as it answers any send. */
  async function sendToFake(request: unknown): Promise<{ status: number; body: unknown }> {
    graph.reset();
    const response = await fetch(`${graph.baseUrl}/v25.0/${graph.phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${graph.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(request),
    });
    return { status: response.status, body: await response.json() };
  }

  it('are the send to a user id and the send to a phone number and a user id', () => {
    expect(documented.map((fixture) => fixture.file)).toEqual([
      'messages/send-to-phone-and-user-id.json',
      'messages/send-to-user-id.json',
    ]);
  });

  it('parse with the schema their meta names and round-trip unchanged', () => {
    for (const fixture of documented) {
      expect(fixture.meta.schema, fixture.file).toBe('SendMessageResponseSchema');
      const result = SendMessageResponseSchema.safeParse(fixture.body);
      expect(result.error?.issues, fixture.file).toBeUndefined();
      expect(result.data, fixture.file).toEqual(fixture.body);
    }
  });

  it('answer a send to a user id with the id as input and as user_id, and no wa_id', () => {
    const fixture = byName('send-to-user-id');
    expect(fixture.request).toMatchObject({ recipient: USER_ID });
    expect(fixture.request).not.toHaveProperty('to');

    const { contacts } = SendMessageResponseSchema.parse(fixture.body);
    expect(contacts).toEqual([{ input: USER_ID, user_id: USER_ID }]);
    expect(contacts?.[0]).not.toHaveProperty('wa_id');
  });

  it('answer a send naming a phone number and a user id as a send to the phone number', () => {
    const fixture = byName('send-to-phone-and-user-id');
    expect(fixture.request).toMatchObject({ to: `+${PHONE}`, recipient: USER_ID });

    const { contacts } = SendMessageResponseSchema.parse(fixture.body);
    expect(contacts).toEqual([{ input: `+${PHONE}`, wa_id: PHONE }]);
    expect(contacts?.[0]).not.toHaveProperty('user_id');
  });

  it('hold a request that Myna accepts only when it names one recipient', () => {
    expect(OutboundMessageSchema.safeParse(byName('send-to-user-id').request).success).toBe(true);
    // Meta sends to the phone number; Myna makes the caller choose.
    expect(
      OutboundMessageSchema.safeParse(byName('send-to-phone-and-user-id').request).success,
    ).toBe(false);
  });

  it("match the fake's answer to a send to a user id", async () => {
    const fixture = byName('send-to-user-id');
    const answer = await sendToFake(fixture.request);

    expect(answer.status).toBe(fixture.status);
    const parsed = SendMessageResponseSchema.parse(answer.body);
    expect(parsed.contacts).toEqual(SendMessageResponseSchema.parse(fixture.body).contacts);
    expect(Object.keys(answer.body as object).sort()).toEqual(
      Object.keys(fixture.body as object).sort(),
    );
  });

  it('differ from the fake in one case: it refuses a send naming a phone number and a user id', async () => {
    const answer = await sendToFake(byName('send-to-phone-and-user-id').request);
    expect(answer.status).toBe(400);
  });

  it('hold only the scrubber placeholders, so scrubbing changes nothing', () => {
    for (const { file, request, body } of documented) {
      expect(scrub({ request, body }), file).toEqual({ request, body });
    }
  });

  it('sit outside the recorded fixtures, which still require recordedOn', () => {
    expect(DOCUMENTED_DIR.startsWith(FIXTURES_DIR)).toBe(false);
    expect(loadFixtures().map((fixture) => fixture.file)).not.toContain(
      expect.stringMatching(/send-to-(phone-and-)?user-id/),
    );
    expect(() => loadFixtures(DOCUMENTED_DIR)).toThrow(/recordedOn/);
  });

  it('reject a fixture that carries recordedOn or lacks writtenOn', () => {
    const base = {
      meta: {
        source: 'A page, updated 2026-09-15',
        writtenOn: '2026-10-11',
        endpoint: '/{phone-number-id}/messages',
        schema: 'SendMessageResponseSchema',
      },
      request: {},
      status: 200,
      body: {},
    };
    expect(DocumentedSchema.safeParse(base).success).toBe(true);
    expect(
      DocumentedSchema.safeParse({ ...base, meta: { ...base.meta, recordedOn: '2026-10-11' } })
        .success,
    ).toBe(false);
    const { writtenOn: _omitted, ...withoutDate } = base.meta;
    expect(DocumentedSchema.safeParse({ ...base, meta: withoutDate }).success).toBe(false);
  });
});
