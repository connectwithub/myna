import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SuccessResponseSchema } from '../src/schemas/common.js';
import {
  CreateTemplateResponseSchema,
  MessageTemplateSchema,
  TemplateListPageSchema,
} from '../src/schemas/templates.js';
import { startFakeGraphApi } from '../src/testing/index.js';
import { type LoadedFixture, loadFixtures } from './support/fixtures.js';

// Recorded Meta responses for template management (written by
// templates.live.test.ts) checked against the schemas and against the fake.
const fixtures = loadFixtures().filter((fixture) => fixture.file.startsWith('templates/'));

const SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  MessageTemplateSchema,
  TemplateListPageSchema,
  CreateTemplateResponseSchema,
  SuccessResponseSchema,
};

/** The template the fake creates before each call, so every endpoint has something to act on. */
const DEFINITION = {
  name: 'myna_drift_check',
  language: 'en_US',
  category: 'UTILITY',
  components: [{ type: 'BODY', text: 'Drift check {{1}}', example: { body_text: [['1']] } }],
};

interface Answer {
  status: number;
  body: unknown;
}

/**
 * Make the call a fixture recorded against a fresh fake that holds one template
 * it created itself. Returns a problem description when no call is defined for
 * the fixture's endpoint.
 */
async function askFake(fixture: LoadedFixture): Promise<Answer | string> {
  const graph = await startFakeGraphApi();
  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const response = await fetch(`${graph.baseUrl}/${fixture.meta.graphVersion}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${graph.accessToken}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    const edge = `/${graph.businessAccountId}/message_templates`;
    const created = await call('POST', edge, DEFINITION);
    const { id } = created.body as { id: string };
    switch (`${fixture.meta.method} ${fixture.meta.endpoint}`) {
      case 'GET /{business-account-id}/message_templates':
        return await call('GET', edge);
      case 'POST /{business-account-id}/message_templates':
        return created;
      case 'DELETE /{business-account-id}/message_templates':
        return await call('DELETE', `${edge}?name=${DEFINITION.name}`);
      case 'GET /{template-id}':
        return await call('GET', `/${id}`);
      case 'POST /{template-id}':
        return await call('POST', `/${id}`, { components: DEFINITION.components });
      default:
        return `no fake call is defined for ${fixture.meta.method} ${fixture.meta.endpoint}`;
    }
  } finally {
    await graph.close();
  }
}

function topLevelKeys(value: unknown): string[] {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.keys(value).sort()
    : [];
}

describe('recorded template responses', () => {
  it('parse with the schema they name and keep every field', () => {
    const problems: string[] = [];
    for (const fixture of fixtures) {
      const schema = SCHEMAS[fixture.meta.schema];
      if (schema === undefined) {
        problems.push(`${fixture.file}: no template schema is named ${fixture.meta.schema}`);
        continue;
      }
      const result = schema.safeParse(fixture.body);
      if (!result.success) {
        problems.push(`${fixture.file}: ${z.prettifyError(result.error)}`);
      } else if (!isDeepStrictEqual(result.data, fixture.body)) {
        problems.push(`${fixture.file}: parsing changed the body`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('match the fake Graph API answer to the same call in status, schema and top-level keys', async () => {
    const problems: string[] = [];
    for (const fixture of fixtures) {
      const answer = await askFake(fixture);
      if (typeof answer === 'string') {
        problems.push(`${fixture.file}: ${answer}`);
        continue;
      }
      if (answer.status !== fixture.status) {
        problems.push(
          `${fixture.file}: Meta answered ${fixture.status}, the fake ${answer.status}`,
        );
      }
      const schema = SCHEMAS[fixture.meta.schema];
      if (schema !== undefined && !schema.safeParse(answer.body).success) {
        problems.push(
          `${fixture.file}: the fake's answer does not parse with ${fixture.meta.schema}`,
        );
      }
      const recorded = topLevelKeys(fixture.body);
      const faked = topLevelKeys(answer.body);
      if (!isDeepStrictEqual(recorded, faked)) {
        problems.push(
          `${fixture.file}: top-level keys differ; Meta [${recorded.join(', ')}], fake [${faked.join(', ')}]`,
        );
      }
    }
    expect(problems).toEqual([]);
  });
});
