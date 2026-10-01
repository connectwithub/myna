import { describe, expect, it } from 'vitest';
import { CloudApiClient } from '../src/index.js';
import type { MessageTemplate } from '../src/schemas/templates.js';
import { type Fixture, writeFixture } from './support/fixtures.js';
import { readLiveEnv } from './support/live-env.js';

// Runs only with `pnpm test:live` and the variables listed in ./support/live-env.ts,
// including MYNA_LIVE_BUSINESS_ACCOUNT_ID. With MYNA_RECORD=1 it writes scrubbed
// responses to test/fixtures/templates/; with MYNA_RECORD_TEMPLATES=1 as well it
// creates a throwaway template and deletes it again.
const live = readLiveEnv();
const businessAccountId = live.businessAccountId;

interface Exchange {
  status: number;
  body: unknown;
}

/** A fetch that keeps every response body exactly as Meta sent it. */
function recordingFetch(exchanges: Exchange[]): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    const text = await response.clone().text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: keep the text.
    }
    exchanges.push({ status: response.status, body });
    return response;
  };
}

/**
 * Header samples come back as signed media URLs, which the shared scrubber does
 * not recognise; replace them before the fixture is written.
 */
function withoutHeaderSamples(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutHeaderSamples);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === 'header_handle' && Array.isArray(child)
        ? child.map((_, i) => `https://media.invalid/header-sample-${i + 1}`)
        : withoutHeaderSamples(child),
    ]),
  );
}

describe.skipIf(!live.enabled || businessAccountId === undefined)('live: templates', () => {
  const exchanges: Exchange[] = [];
  const client = () =>
    new CloudApiClient({
      accessToken: live.accessToken,
      phoneNumberId: live.phoneNumberId,
      businessAccountId,
      fetch: recordingFetch(exchanges),
    });

  /** Write the last response as `test/fixtures/templates/<file>` when recording is on. */
  const record = (
    file: string,
    method: Fixture['meta']['method'],
    endpoint: string,
    schema: string,
    apiVersion: string,
  ): void => {
    const last = exchanges.at(-1);
    if (last === undefined) throw new Error(`Nothing to record for ${file}`);
    writeFixture(
      `templates/${file}`,
      {
        meta: {
          method,
          endpoint,
          graphVersion: apiVersion,
          schema,
          recordedOn: new Date().toISOString().slice(0, 10),
        },
        status: last.status,
        body: withoutHeaderSamples(last.body),
      },
      live,
    );
  };

  it('Meta returns a page of templates and one template by id', async () => {
    const wa = client();
    const page: MessageTemplate[] = [];
    for await (const template of wa.templates.list({ limit: 2, maxPages: 1 })) page.push(template);
    record(
      'list-page.json',
      'GET',
      '/{business-account-id}/message_templates',
      'TemplateListPageSchema',
      wa.transport.apiVersion,
    );

    const first = page[0];
    // A business account without templates has nothing to read back.
    if (first === undefined) return;
    const got = await wa.templates.get(first.id);
    expect(got).toMatchObject({ id: first.id, name: first.name, language: first.language });
    record('get.json', 'GET', '/{template-id}', 'MessageTemplateSchema', wa.transport.apiVersion);
  });

  it.skipIf(!live.recordTemplates)('Meta creates and deletes a throwaway template', async () => {
    const wa = client();
    const name = `myna_test_${Date.now()}`;
    let mayExist = false;
    try {
      // Set before the call: a dropped connection can still have created it.
      mayExist = true;
      const created = await wa.templates.create({
        name,
        language: 'en_US',
        category: 'UTILITY',
        allow_category_change: true,
        components: [{ type: 'BODY', text: 'Myna check {{1}}', example: { body_text: [['42']] } }],
      });
      expect(created.id).toMatch(/^\d+$/);
      record(
        'create.json',
        'POST',
        '/{business-account-id}/message_templates',
        'CreateTemplateResponseSchema',
        wa.transport.apiVersion,
      );

      await wa.templates.delete({ name });
      mayExist = false;
      record(
        'delete.json',
        'DELETE',
        '/{business-account-id}/message_templates',
        'SuccessResponseSchema',
        wa.transport.apiVersion,
      );
    } finally {
      // Clean up even when an assertion or a recording failed.
      if (mayExist) await wa.templates.delete({ name }).catch(() => undefined);
    }
  });
});
