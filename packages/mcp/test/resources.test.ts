import {
  DEFAULT_GRAPH_API_VERSION,
  LIMITS,
  MEDIA_TYPES,
  META_ERROR_CODES,
  type MessageTemplate,
} from '@mynakit/cloud-api';
import { afterEach, describe, expect, it } from 'vitest';
import { RESOURCE_URIS } from '../src/index.js';
import { CATEGORY_GUIDANCE, ERROR_NOTES, findErrorNote } from '../src/knowledge/error-notes.js';
import { errorsContent, limitsContent, readTemplates, resources } from '../src/resources/index.js';
import { type Harness, type HarnessOptions, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

/** Read a resource and parse its one JSON text content. */
async function read(uri: string): Promise<unknown> {
  if (harness === undefined) throw new Error('no harness');
  const result = await harness.readResource(uri);
  expectNoSecrets(result);
  expect(result.contents).toHaveLength(1);
  const [content] = result.contents;
  expect(content).toMatchObject({ uri, mimeType: 'application/json' });
  return JSON.parse((content as { text: string }).text);
}

async function start(options: HarnessOptions = {}): Promise<Harness> {
  harness = await startHarness(options);
  return harness;
}

describe('the resources', () => {
  it('each read returns one JSON text that parses', async () => {
    await start();
    for (const uri of RESOURCE_URIS) expect(await read(uri), uri).toBeTypeOf('object');
  });

  it('are listed in order, as JSON, and served only with a business account id for templates', async () => {
    const h = await start();
    const { resources: listed } = await h.client.listResources();
    expect(listed.map(({ uri, mimeType }) => [uri, mimeType])).toEqual(
      RESOURCE_URIS.map((uri) => [uri, 'application/json']),
    );
    for (const resource of resources) {
      expect(resource.description).not.toBe('');
      expect(resource.listed(h.runtime.ctx)).toBe(true);
    }
    await h.close();
    harness = undefined;

    const live = await start({ live: true, server: { businessAccountId: undefined } });
    const uris = (await live.client.listResources()).resources.map((resource) => resource.uri);
    expect(uris).toEqual(RESOURCE_URIS.filter((uri) => uri !== 'myna://templates'));
    await expect(live.readResource('myna://templates')).rejects.toThrow();
    expect(live.graph.requests).toEqual([]);
  });
});

describe('myna://phone-number and myna://business-profile', () => {
  it('hold the fake’s records in a dry run', async () => {
    const h = await start();
    expect(await read('myna://phone-number')).toEqual(await h.runtime.ctx.client.phoneNumber.get());
    expect(await read('myna://business-profile')).toEqual(
      await h.runtime.ctx.client.businessProfile.get(),
    );
    expect(await read('myna://phone-number')).toMatchObject({ verified_name: 'Myna Test' });
  });

  it('read the configured number in live mode, with GET requests only', async () => {
    const h = await start({ live: true });
    const phoneNumber = (await read('myna://phone-number')) as { id?: string };
    expect(phoneNumber).toEqual(await h.runtime.ctx.client.phoneNumber.get());
    expect(await read('myna://business-profile')).toBeTypeOf('object');
    expect(h.graph.requests.map((request) => request.method)).toEqual(['GET', 'GET', 'GET']);
    expect(h.graph.requests[0]?.path).toContain(h.graph.phoneNumberId);
  });

  it('turn a Graph failure into a JSON-RPC error with Meta’s code, and no secret', async () => {
    const h = await start({
      live: true,
      fake: { accessToken: TOKEN_CANARY },
      server: { accessToken: TOKEN_CANARY },
    });
    h.graph.failNext({
      kind: 'meta-error',
      status: 401,
      code: 190,
      message: `Error validating access token ${TOKEN_CANARY}`,
    });
    const failure = await h.readResource('myna://phone-number').then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('190');
    expect((failure as Error).message).toContain('auth');
    expectNoSecrets(failure);
    expectNoSecrets(h.logs.lines);
  });
});

describe('myna://templates', () => {
  it('holds every template of the fake with its components', async () => {
    const h = await start();
    const content = (await read('myna://templates')) as {
      templates: MessageTemplate[];
      truncated: boolean;
    };
    expect(content.truncated).toBe(false);
    expect(
      content.templates.map(({ id, name, language, status, category, components }) => ({
        id,
        name,
        language,
        status,
        category,
        components,
      })),
    ).toEqual(
      h.graph.templates.map(({ id, name, language, status, category, components }) => ({
        id,
        name,
        language,
        status,
        category,
        components,
      })),
    );
    expect(content.templates.map((template) => template.name)).toEqual([
      'hello_world',
      'order_update',
      'seasonal_offer',
      'login_code',
    ]);
  });

  it('stops at its cap and says it was truncated', async () => {
    const h = await start();
    const ctx = { ...h.runtime.ctx, signal: new AbortController().signal };
    const two = await readTemplates(ctx, 2);
    expect(two.templates.map((template) => template.name)).toEqual(['hello_world', 'order_update']);
    expect(two.truncated).toBe(true);
    const three = await readTemplates(ctx, 3);
    expect(three.templates).toHaveLength(3);
    expect(three.truncated).toBe(true);
    const four = await readTemplates(ctx, 4);
    expect(four.templates).toHaveLength(4);
    expect(four.truncated).toBe(false);
  });

  it('stops reading when the read is cancelled', async () => {
    const h = await start();
    const controller = new AbortController();
    controller.abort();
    await expect(readTemplates({ ...h.runtime.ctx, signal: controller.signal })).rejects.toThrow();
  });
});

describe('myna://errors', () => {
  it('lists the six categories with their guidance', async () => {
    await start();
    const content = (await read('myna://errors')) as ReturnType<typeof errorsContent>;
    expect(content.categories).toEqual(Object.values(CATEGORY_GUIDANCE));
    expect(content.categories.map((entry) => entry.category)).toEqual([
      'auth',
      'rate_limit',
      'template',
      'recipient',
      'transient',
      'permanent',
    ]);
  });

  it('lists every code of the table with its note', async () => {
    await start();
    const content = (await read('myna://errors')) as ReturnType<typeof errorsContent>;
    expect(
      content.codes.map(({ code, category, retryable }) => ({ code, category, retryable })),
    ).toEqual(
      META_ERROR_CODES.map(({ code, category, retryable }) => ({ code, category, retryable })),
    );
    for (const entry of content.codes) {
      const note = findErrorNote(entry.code);
      if (note === undefined) {
        expect(entry, String(entry.code)).not.toHaveProperty('hint');
      } else {
        expect(entry, String(entry.code)).toMatchObject({ title: note.title, hint: note.hint });
      }
    }
    expect(content.codes.find((entry) => entry.code === 100)?.subcodes).toEqual([
      {
        subcode: 33,
        title: ERROR_NOTES.get('100/33')?.title,
        hint: ERROR_NOTES.get('100/33')?.hint,
      },
    ]);
    expect(content.codes.find((entry) => entry.code === 131030)).not.toHaveProperty('subcodes');
    expect(errorsContent()).toEqual(content);
  });
});

describe('myna://limits', () => {
  it('holds LIMITS, MEDIA_TYPES and the Graph API version', async () => {
    await start();
    expect(await read('myna://limits')).toEqual({
      limits: LIMITS,
      mediaTypes: MEDIA_TYPES,
      graphApiVersion: DEFAULT_GRAPH_API_VERSION,
    });
  });

  it('names the configured Graph API version', async () => {
    const h = await start({ server: { dryRun: true, graphApiVersion: 'v24.0' } });
    expect(limitsContent(h.runtime.ctx).graphApiVersion).toBe('v24.0');
    expect(await read('myna://limits')).toMatchObject({ graphApiVersion: 'v24.0' });
  });
});

describe('an unknown resource', () => {
  it('is a JSON-RPC error, not empty contents', async () => {
    const h = await start();
    await expect(h.readResource('myna://nope')).rejects.toThrow();
  });
});
