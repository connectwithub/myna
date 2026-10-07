import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CloudApiClient,
  MynaError,
  PermanentError,
  UnexpectedResponseError,
  ValidationError,
} from '../src/index.js';
import type { MessageTemplate } from '../src/schemas/templates.js';
import {
  type FakeGraphApi,
  type FakeStoredTemplate,
  startFakeGraphApi,
} from '../src/testing/index.js';

// End to end over real HTTP against the fake Graph API.

function seed(n: number, overrides: Partial<FakeStoredTemplate> = {}): FakeStoredTemplate {
  return {
    id: String(410_000_000_000_000 + n),
    name: `seed_${n}`,
    language: 'en_US',
    status: 'APPROVED',
    category: 'UTILITY',
    components: [{ type: 'BODY', text: `Seed ${n}` }],
    ...overrides,
  };
}

function clientFor(graph: FakeGraphApi, fetch?: typeof globalThis.fetch): CloudApiClient {
  return new CloudApiClient({
    accessToken: graph.accessToken,
    phoneNumberId: graph.phoneNumberId,
    businessAccountId: graph.businessAccountId,
    baseUrl: graph.baseUrl,
    retry: { baseDelayMs: 0, maxDelayMs: 5 },
    ...(fetch === undefined ? {} : { fetch }),
  });
}

async function collect(iterable: AsyncIterable<MessageTemplate>): Promise<MessageTemplate[]> {
  const out: MessageTemplate[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

/** A fetch that keeps a copy of every JSON response body. */
function recordingFetch(bodies: unknown[]): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    bodies.push(await response.clone().json());
    return response;
  };
}

/** A fetch that makes every page after the first hand back the cursor it was asked for. */
function stuckCursorFetch(): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    const after = new URL(String(input)).searchParams.get('after');
    if (after === null) return response;
    const body = (await response.json()) as { paging: { cursors: { after?: string } } };
    body.paging.cursors.after = after;
    return new Response(JSON.stringify(body), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

interface RawAnswer {
  status: number;
  body: { error?: { code?: number; error_data?: { details?: string } } };
}

/** A component list for calls whose content does not matter. */
const BODY_ONLY = [{ type: 'BODY', text: 'Hi' }];

/** Call the fake directly, without the client's validation. */
async function raw(
  graph: FakeGraphApi,
  method: string,
  path: string,
  body?: unknown,
): Promise<RawAnswer> {
  const response = await fetch(`${graph.baseUrl}/v25.0${path}`, {
    method,
    headers: {
      authorization: `Bearer ${graph.accessToken}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as RawAnswer['body'] };
}

describe('listing templates end to end', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi({
      templatePageSize: 2,
      templates: [
        seed(1),
        seed(2),
        seed(3),
        seed(4, { status: 'PAUSED', quality_score: { score: 'RED' } }),
        seed(5),
      ],
    });
  });
  afterAll(() => graph.close());
  beforeEach(() => {
    graph.reset();
    wa = clientFor(graph);
  });

  it('yields all five templates in order over three requests that follow the after cursor', async () => {
    const pages: unknown[] = [];
    const listed = await collect(clientFor(graph, recordingFetch(pages)).templates.list());

    expect(listed.map((t) => t.name)).toEqual(['seed_1', 'seed_2', 'seed_3', 'seed_4', 'seed_5']);
    expect(graph.requests).toHaveLength(3);
    expect(graph.requests.map((r) => `${r.method} ${r.path}`)).toEqual(
      Array(3).fill(`GET /v25.0/${graph.businessAccountId}/message_templates`),
    );
    const cursors = pages.map(
      (p) => (p as { paging?: { cursors?: { after?: string } } }).paging?.cursors?.after,
    );
    expect(graph.requests[0]?.query.after).toBeUndefined();
    expect(graph.requests[1]?.query.after).toBe(cursors[0]);
    expect(graph.requests[2]?.query.after).toBe(cursors[1]);
    expect(pages[2]).not.toHaveProperty('paging.next');
  });

  it('sends limit, status and name as query parameters', async () => {
    const listed = await collect(
      wa.templates.list({ limit: 1, status: 'APPROVED', name: 'seed_3' }),
    );

    expect(listed.map((t) => t.name)).toEqual(['seed_3']);
    expect(graph.requests).toHaveLength(1);
    expect(graph.requests[0]?.query).toEqual({ limit: '1', status: 'APPROVED', name: 'seed_3' });
  });

  it('uses limit as the page size', async () => {
    await collect(wa.templates.list({ limit: 4 }));
    expect(graph.requests).toHaveLength(2);
  });

  it('filters by review status', async () => {
    const listed = await collect(wa.templates.list({ status: 'PAUSED' }));
    expect(listed.map((t) => t.name)).toEqual(['seed_4']);
  });

  it('asks for extra fields on top of the ones a template needs', async () => {
    const listed = await collect(wa.templates.list({ fields: ['quality_score'] }));

    expect(graph.requests[0]?.query.fields).toBe(
      'id,name,language,status,category,components,quality_score',
    );
    expect(listed.find((t) => t.name === 'seed_4')?.quality_score).toEqual({ score: 'RED' });
  });

  it('stops after one request with maxPages: 1, without an error', async () => {
    const listed = await collect(wa.templates.list({ maxPages: 1 }));
    expect(listed.map((t) => t.name)).toEqual(['seed_1', 'seed_2']);
    expect(graph.requests).toHaveLength(1);
  });

  it('throws UnexpectedResponseError instead of looping when the after cursor stops advancing', async () => {
    const stuck = clientFor(graph, stuckCursorFetch());
    const error = await collect(stuck.templates.list()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(graph.requests).toHaveLength(2);
  });

  it('answers a cursor that names no template with 100', async () => {
    const answer = await raw(
      graph,
      'GET',
      `/${graph.businessAccountId}/message_templates?after=bm90LWEtY3Vyc29y`,
    );
    expect(answer.status).toBe(400);
    expect(answer.body.error?.code).toBe(100);
  });
});

describe('managing templates end to end', () => {
  const futureTemplate = seed(1, {
    name: 'future_offer',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Hello' },
      { type: 'BODY', text: 'Your code is {{1}}', example: { body_text: [['1234']] } },
      { type: 'SPINNING_WHEEL', segments: [{ label: 'win', weight: 3 }], spin_ms: 900 },
      { type: 'FOOTER', text: 'Reply STOP to opt out' },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'QUICK_REPLY', text: 'Spin again', haptic: 'strong' },
          { type: 'HOLOGRAM', text: 'Look closer' },
        ],
      },
    ],
    review_hints: { tone: 'friendly', levels: [1, 2] },
  });
  /** The seed as the fake returns it: every field kept, plus the flags Meta puts on every template. */
  const futureTemplateAnswer = {
    ...futureTemplate,
    disable_ios_autofill: false,
    is_primary_device_delivery_only: false,
  };
  const english = seed(2, { name: 'welcome' });
  const spanish = seed(3, { name: 'welcome', language: 'es' });

  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi({ templates: [futureTemplate, english, spanish] });
  });
  afterAll(() => graph.close());
  beforeEach(() => {
    graph.reset();
    wa = clientFor(graph);
  });

  it('refuses every method on a client without businessAccountId, before any request', async () => {
    const noAccount = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
    });
    // `list` throws when called; the async wrappers turn every throw into a rejection.
    const attempts: Array<() => Promise<unknown>> = [
      async () => collect(noAccount.templates.list()),
      async () => noAccount.templates.get(english.id),
      async () =>
        noAccount.templates.create({
          name: 'new_one',
          language: 'en_US',
          category: 'UTILITY',
          components: [{ type: 'BODY', text: 'Hi' }],
        }),
      async () => noAccount.templates.edit(english.id, { components: BODY_ONLY }),
      async () => noAccount.templates.delete({ name: 'welcome' }),
    ];

    for (const attempt of attempts) {
      const error = await attempt().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MynaError);
      expect((error as Error).message).toContain('businessAccountId');
    }
    expect(graph.requests).toEqual([]);
  });

  it('reads a template with unknown component and button fields unchanged', async () => {
    const got = await wa.templates.get(futureTemplate.id);

    expect(got).toEqual(futureTemplateAnswer);
    expect(graph.requests[0]).toMatchObject({ method: 'GET', path: `/v25.0/${futureTemplate.id}` });
  });

  it('lists a template with unknown fields unchanged', async () => {
    const listed = await collect(wa.templates.list({ name: 'future_offer' }));
    expect(listed).toEqual([futureTemplateAnswer]);
  });

  it('returns the two boolean flags on every template, false unless a seed sets them', async () => {
    const other = await startFakeGraphApi({
      templates: [
        seed(8, { name: 'plain' }),
        seed(9, {
          name: 'flagged',
          disable_ios_autofill: true,
          is_primary_device_delivery_only: true,
        }),
      ],
    });
    try {
      const client = clientFor(other);
      const flagsOf = (t: MessageTemplate) => [
        t.name,
        t.disable_ios_autofill,
        t.is_primary_device_delivery_only,
      ];
      expect((await collect(client.templates.list())).map(flagsOf)).toEqual([
        ['plain', false, false],
        ['flagged', true, true],
      ]);

      const created = await client.templates.create({
        name: 'order_shipped',
        language: 'en_US',
        category: 'UTILITY',
        components: [{ type: 'BODY', text: 'Shipped' }],
      });
      expect(flagsOf(await client.templates.get(created.id))).toEqual([
        'order_shipped',
        false,
        false,
      ]);
      expect(created).toEqual({ id: expect.any(String), status: 'PENDING', category: 'UTILITY' });
    } finally {
      await other.close();
    }
  });

  it('answers an unknown template id with PermanentError 100/33', async () => {
    const error = await wa.templates.get('499999999999999').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error).toMatchObject({ code: 100, subcode: 33 });
  });

  it('creates a template on the business account and returns id, status and category', async () => {
    const definition = {
      name: 'order_shipped',
      language: 'en_US',
      category: 'UTILITY',
      components: [
        { type: 'BODY', text: 'Order {{1}} shipped', example: { body_text: [['A-1']] } },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Thanks' }] },
      ],
    };
    const created = await wa.templates.create(definition);

    expect(created).toEqual({ id: expect.any(String), status: 'PENDING', category: 'UTILITY' });
    expect(graph.requests[0]).toMatchObject({
      method: 'POST',
      path: `/v25.0/${graph.businessAccountId}/message_templates`,
      body: definition,
    });
    expect(graph.templates.find((t) => t.id === created.id)).toMatchObject({
      ...definition,
      status: 'PENDING',
    });
    expect(await wa.templates.get(created.id)).toMatchObject({ name: 'order_shipped' });
  });

  it('refuses a second template with the same name and language with PermanentError 100', async () => {
    const error = await wa.templates
      .create({
        name: 'welcome',
        language: 'en_US',
        category: 'MARKETING',
        components: [{ type: 'BODY', text: 'Hi again' }],
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PermanentError);
    expect(error).toMatchObject({ code: 100 });
    expect((error as PermanentError).details).toContain('welcome');
    expect(graph.templates.filter((t) => t.name === 'welcome')).toHaveLength(2);
  });

  it('creates the same name in another language', async () => {
    const created = await wa.templates.create({
      name: 'welcome',
      language: 'fr',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Bonjour' }],
    });
    expect(graph.templates.find((t) => t.id === created.id)?.language).toBe('fr');
  });

  it.each([
    ['uppercase letters', { name: 'Order_Shipped' }],
    ['spaces', { name: 'order shipped' }],
    [
      'a buttons component that is not last',
      {
        components: [
          { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Ok' }] },
          { type: 'BODY', text: 'Hi' },
        ],
      },
    ],
  ])('rejects a template with %s before any request', async (_, change) => {
    const error = await wa.templates
      .create({
        name: 'order_shipped',
        language: 'en_US',
        category: 'UTILITY',
        components: [{ type: 'BODY', text: 'Hi' }],
        ...change,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ValidationError);
    expect(graph.requests).toEqual([]);
  });

  it('edits by sending the full component list, which replaces the stored one wholesale', async () => {
    const before = await wa.templates.get(futureTemplate.id);
    const components = before.components
      .filter((c) => c.type !== 'FOOTER')
      .map((c) => (c.type === 'BODY' ? { ...c, text: 'Your new code is {{1}}' } : c));

    await wa.templates.edit(futureTemplate.id, { components, category: 'MARKETING' });

    const sent = graph.requests[1];
    expect(sent).toMatchObject({ method: 'POST', path: `/v25.0/${futureTemplate.id}` });
    expect(sent?.body).toEqual({ components, category: 'MARKETING' });
    // The unknown component and the unknown button field went out unchanged.
    expect(sent?.body).toMatchObject({
      components: [
        futureTemplate.components[0],
        { type: 'BODY', text: 'Your new code is {{1}}' },
        futureTemplate.components[2],
        futureTemplate.components[4],
      ],
    });
    const stored = graph.templates.find((t) => t.id === futureTemplate.id);
    expect(stored?.components).toEqual(components);
    expect(stored?.components.some((c) => c.type === 'FOOTER')).toBe(false);
    expect(stored).toMatchObject({
      category: 'MARKETING',
      name: 'future_offer',
      status: 'APPROVED',
    });
    expect(await wa.templates.get(futureTemplate.id)).toEqual({
      ...futureTemplateAnswer,
      category: 'MARKETING',
      components,
    });
  });

  it('answers an edit of an unknown template id with PermanentError 100/33', async () => {
    const error = await wa.templates
      .edit('499999999999999', { components: BODY_ONLY })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 100, subcode: 33 });
  });

  it('deletes every language of a name', async () => {
    await wa.templates.delete({ name: 'welcome' });

    expect(graph.requests[0]).toMatchObject({
      method: 'DELETE',
      path: `/v25.0/${graph.businessAccountId}/message_templates`,
      query: { name: 'welcome' },
    });
    expect(graph.templates.map((t) => t.name)).toEqual(['future_offer']);
  });

  it('deletes one language when given the template id', async () => {
    await wa.templates.delete({ name: 'welcome', id: spanish.id });

    expect(graph.requests[0]?.query).toEqual({ name: 'welcome', hsm_id: spanish.id });
    expect(graph.templates.map((t) => t.id)).toEqual([futureTemplate.id, english.id]);
  });

  it('answers a delete of a name it does not hold with PermanentError 100', async () => {
    const error = await wa.templates.delete({ name: 'missing' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error).toMatchObject({ code: 100 });
  });

  it('checks writes with the client schemas even when the client is bypassed', async () => {
    const create = await raw(graph, 'POST', `/${graph.businessAccountId}/message_templates`, {
      name: 'Bad Name',
      language: 'en_US',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Hi' }],
    });
    expect(create.status).toBe(400);
    expect(create.body.error?.code).toBe(100);
    expect(create.body.error?.error_data?.details).toContain('name');

    const edit = await raw(graph, 'POST', `/${english.id}`, {
      components: [
        { type: 'BUTTONS', buttons: [] },
        { type: 'BODY', text: 'Hi' },
      ],
    });
    expect(edit.body.error?.error_data?.details).toContain('components.0.type');

    const remove = await raw(graph, 'DELETE', `/${graph.businessAccountId}/message_templates`);
    expect(remove.body.error?.code).toBe(100);
    expect(graph.templates).toHaveLength(3);
  });

  it('manages a template from create to delete', async () => {
    const created = await wa.templates.create({
      name: 'order_shipped',
      language: 'en_US',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text: 'Your order {{1}} has shipped.',
          example: { body_text: [['A-1042']] },
        },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Track it' }] },
      ],
    });

    const pending: string[] = [];
    for await (const template of wa.templates.list({ status: 'PENDING' })) {
      pending.push(template.name);
    }
    expect(pending).toEqual(['order_shipped']);

    const template = await wa.templates.get(created.id);
    await wa.templates.edit(created.id, {
      components: template.components.map((c) =>
        c.type === 'BODY' ? { ...c, text: 'Order {{1}} is on its way.' } : c,
      ),
    });
    expect((await wa.templates.get(created.id)).components[0]).toMatchObject({
      text: 'Order {{1}} is on its way.',
    });

    await wa.templates.delete({ name: 'order_shipped' });
    expect(graph.templates.some((t) => t.name === 'order_shipped')).toBe(false);
  });
});
