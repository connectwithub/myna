import { describe, expect, it, vi } from 'vitest';
import {
  CloudApiClient,
  LIMITS,
  MynaError,
  NetworkError,
  UnexpectedResponseError,
  ValidationError,
} from '../src/index.js';
import type { MessageTemplate } from '../src/schemas/templates.js';

type Reply = { status?: number; body: unknown } | Error;

interface Call {
  method: string;
  url: URL;
  body: unknown;
}

/** A client whose fetch answers with `replies` in order and records every call. */
function client(replies: Reply[], options: { businessAccountId?: string | undefined } = {}) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error('no reply queued');
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  });
  const wa = new CloudApiClient({
    accessToken: 't',
    phoneNumberId: '123',
    businessAccountId: 'businessAccountId' in options ? options.businessAccountId : '456',
    fetch,
    retry: { baseDelayMs: 0, maxDelayMs: 1 },
  });
  return { wa, calls, fetch };
}

function template(id: string, overrides: Partial<MessageTemplate> = {}): MessageTemplate {
  return {
    id,
    name: `template_${id}`,
    language: 'en_US',
    status: 'APPROVED',
    category: 'UTILITY',
    components: [{ type: 'BODY', text: `Body ${id}` }],
    ...overrides,
  };
}

function page(templates: MessageTemplate[], after?: string, next = after !== undefined) {
  return {
    body: {
      data: templates,
      ...(after === undefined
        ? {}
        : {
            paging: {
              cursors: { before: `before-${after}`, after },
              ...(next
                ? { next: `https://graph.facebook.com/v25.0/456/message_templates?after=${after}` }
                : {}),
            },
          }),
    },
  };
}

async function collect(iterable: AsyncIterable<MessageTemplate>): Promise<MessageTemplate[]> {
  const out: MessageTemplate[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const dropped = () => new TypeError('fetch failed');

const createInput = {
  name: 'order_update',
  language: 'en_US',
  category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Order {{1}} shipped', example: { body_text: [['A-1']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Thanks' }] },
  ],
};

describe('templates without a business account id', () => {
  it('throw MynaError naming businessAccountId from every method, before any request', async () => {
    const { wa, fetch } = client([], { businessAccountId: undefined });
    const failures: unknown[] = [];
    try {
      wa.templates.list();
    } catch (error) {
      failures.push(error);
    }
    failures.push(await wa.templates.get('1').catch((e: unknown) => e));
    failures.push(await wa.templates.create(createInput).catch((e: unknown) => e));
    failures.push(
      await wa.templates.edit('1', { components: createInput.components }).catch((e: unknown) => e),
    );
    failures.push(await wa.templates.delete({ name: 'order_update' }).catch((e: unknown) => e));

    expect(failures).toHaveLength(5);
    for (const error of failures) {
      expect(error).toBeInstanceOf(MynaError);
      expect(error).not.toBeInstanceOf(ValidationError);
      expect((error as MynaError).message).toContain('businessAccountId');
      expect((error as MynaError).retryable).toBe(false);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('templates.list', () => {
  it('yields every template across pages, following the after cursor', async () => {
    const { wa, calls } = client([
      page([template('1'), template('2')], 'c1'),
      page([template('3'), template('4')], 'c2'),
      page([template('5')], 'c3', false),
    ]);

    const names = (await collect(wa.templates.list())).map((t) => t.id);

    expect(names).toEqual(['1', '2', '3', '4', '5']);
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'GET /v25.0/456/message_templates',
      'GET /v25.0/456/message_templates',
      'GET /v25.0/456/message_templates',
    ]);
    expect(calls.map((c) => c.url.searchParams.get('after'))).toEqual([null, 'c1', 'c2']);
  });

  it('sends limit, status and name as query parameters, and no field list by default', async () => {
    const { wa, calls } = client([page([template('1')])]);
    await collect(wa.templates.list({ limit: 2, status: 'APPROVED', name: 'template_1' }));

    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      limit: '2',
      status: 'APPROVED',
      name: 'template_1',
    });
  });

  it('adds the fields a template needs to a requested field list', async () => {
    const { wa, calls } = client([page([template('1', { quality_score: { score: 'GREEN' } })])]);
    const [first] = await collect(wa.templates.list({ fields: ['quality_score', 'name'] }));

    expect(calls[0]?.url.searchParams.get('fields')).toBe(
      'id,name,language,status,category,components,quality_score',
    );
    expect(first?.quality_score).toEqual({ score: 'GREEN' });
  });

  it('stops after maxPages without an error', async () => {
    const { wa, calls } = client([page([template('1')], 'c1'), page([template('2')], 'c2')]);
    const ids = (await collect(wa.templates.list({ maxPages: 1 }))).map((t) => t.id);

    expect(ids).toEqual(['1']);
    expect(calls).toHaveLength(1);
  });

  it('throws UnexpectedResponseError when a page repeats a cursor it already followed', async () => {
    const { wa, calls } = client([
      page([template('1')], 'c1'),
      page([template('2')], 'c1'),
      page([template('3')], 'c1'),
    ]);
    const seen: string[] = [];
    const error = await (async () => {
      for await (const t of wa.templates.list()) seen.push(t.id);
    })().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect((error as Error).message).toContain('cursor');
    expect(seen).toEqual(['1']);
    expect(calls).toHaveLength(2);
  });

  it('throws UnexpectedResponseError when a cursor comes back after a detour', async () => {
    const { wa } = client([
      page([template('1')], 'c1'),
      page([template('2')], 'c2'),
      page([template('3')], 'c1'),
    ]);
    await expect(collect(wa.templates.list())).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it('throws UnexpectedResponseError when a page has a next link but no after cursor', async () => {
    const { wa } = client([
      { body: { data: [template('1')], paging: { next: 'https://graph.facebook.com/next' } } },
    ]);
    await expect(collect(wa.templates.list())).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it('ends at a page without a next link, even one that carries cursors', async () => {
    const { wa, calls } = client([page([template('1')], 'c1', false)]);
    expect(await collect(wa.templates.list())).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('ends at an empty page without paging', async () => {
    const { wa } = client([{ body: { data: [] } }]);
    expect(await collect(wa.templates.list())).toEqual([]);
  });

  it('retries a page after a dropped connection', async () => {
    const { wa, calls } = client([dropped(), page([template('1')])]);
    expect(await collect(wa.templates.list())).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['a zero limit', { limit: 0 }],
    ['a fractional maxPages', { maxPages: 1.5 }],
    ['an empty name', { name: '' }],
    ['an empty field', { fields: [' '] }],
  ])('rejects %s when called, before any request', (_, options) => {
    const { wa, fetch } = client([]);
    expect(() => wa.templates.list(options)).toThrow(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('templates.get', () => {
  it('GETs the template by id and keeps unknown component types and button fields', async () => {
    const stored = template('77', {
      components: [
        { type: 'BODY', text: 'Hi' },
        { type: 'SPINNING_WHEEL', segments: [{ label: 'a' }] },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes', glow: true }] },
      ],
      library_template_name: 'sample',
    });
    const { wa, calls } = client([{ body: stored }]);

    const got = await wa.templates.get('77');

    expect(calls[0]).toMatchObject({ method: 'GET' });
    expect(calls[0]?.url.pathname).toBe('/v25.0/77');
    expect(got).toEqual(stored);
  });

  it('throws UnexpectedResponseError when the body is not a template', async () => {
    const { wa } = client([{ body: { id: '77' } }]);
    await expect(wa.templates.get('77')).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it('rejects a non-numeric id before any request', async () => {
    const { wa, fetch } = client([]);
    await expect(wa.templates.get('../456')).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('templates.create', () => {
  it('POSTs the template to the business account and returns id, status and category', async () => {
    const { wa, calls } = client([{ body: { id: '901', status: 'PENDING', category: 'UTILITY' } }]);

    const created = await wa.templates.create({ ...createInput, allow_category_change: true });

    expect(created).toEqual({ id: '901', status: 'PENDING', category: 'UTILITY' });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url.pathname).toBe('/v25.0/456/message_templates');
    expect(calls[0]?.body).toEqual({ ...createInput, allow_category_change: true });
  });

  it('sends fields Myna does not name unchanged', async () => {
    const { wa, calls } = client([{ body: { id: '901', status: 'PENDING', category: 'UTILITY' } }]);
    const input = {
      ...createInput,
      message_send_ttl_seconds: 3600,
      components: [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['4::aW1n'] } },
        { type: 'BODY', text: 'Hi', future_option: { on: true } },
      ],
    };
    await wa.templates.create(input);
    expect(calls[0]?.body).toEqual(input);
  });

  it('accepts a buttons component last in either letter case', async () => {
    const { wa } = client([{ body: { id: '901', status: 'PENDING', category: 'UTILITY' } }]);
    await expect(
      wa.templates.create({
        ...createInput,
        components: [
          { type: 'body', text: 'Hi' },
          { type: 'buttons', buttons: [{ type: 'quick_reply', text: 'Ok' }] },
        ],
      }),
    ).resolves.toMatchObject({ id: '901' });
  });

  it.each([
    ['a name with uppercase letters', { name: 'Order_Update' }, ['name']],
    ['a name with spaces', { name: 'order update' }, ['name']],
    ['an empty name', { name: '' }, ['name']],
    ['a name over the length cap', { name: 'a'.repeat(LIMITS.templateName + 1) }, ['name']],
    ['no components', { components: [] }, ['components']],
    [
      'a buttons component that is not last',
      {
        components: [
          { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Ok' }] },
          { type: 'BODY', text: 'Hi' },
        ],
      },
      ['components', 0, 'type'],
    ],
    [
      'a lowercase buttons component that is not last',
      {
        components: [
          { type: 'body', text: 'Hi' },
          { type: 'buttons', buttons: [] },
          { type: 'footer', text: 'Bye' },
        ],
      },
      ['components', 1, 'type'],
    ],
    ['a missing language', { language: '' }, ['language']],
  ])('rejects %s before any request', async (_, change, path) => {
    const { wa, fetch } = client([]);
    const error = await wa.templates.create({ ...createInput, ...change }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues.map((i) => i.path)).toContainEqual(path);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is not retried after a dropped connection, since Meta may have created it', async () => {
    const { wa, calls } = client([dropped()]);
    const error = await wa.templates.create(createInput).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).deliveryUnknown).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('templates.edit', () => {
  it('POSTs the full component list, and the category when given, to the template id', async () => {
    const { wa, calls } = client([{ body: { success: true } }]);
    const input = { components: createInput.components, category: 'MARKETING' };

    await expect(wa.templates.edit('77', input)).resolves.toBeUndefined();

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url.pathname).toBe('/v25.0/77');
    expect(calls[0]?.body).toEqual(input);
  });

  it('sends only the components when no category is given', async () => {
    const { wa, calls } = client([{ body: { success: true } }]);
    await wa.templates.edit('77', { components: createInput.components });
    expect(calls[0]?.body).toEqual({ components: createInput.components });
  });

  it('is retried after a dropped connection, since repeating a full replace is harmless', async () => {
    const { wa, calls } = client([dropped(), { body: { success: true } }]);
    await wa.templates.edit('77', { components: createInput.components });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
  });

  it('throws UnexpectedResponseError when Meta answers success: false', async () => {
    const { wa } = client([{ body: { success: false } }]);
    await expect(
      wa.templates.edit('77', { components: createInput.components }),
    ).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it('rejects a buttons component that is not last before any request', async () => {
    const { wa, fetch } = client([]);
    const error = await wa.templates
      .edit('77', { components: [...createInput.components].reverse() })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues[0]?.path).toEqual(['components', 0, 'type']);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('templates.delete', () => {
  it('DELETEs every language of a name', async () => {
    const { wa, calls } = client([{ body: { success: true } }]);
    await expect(wa.templates.delete({ name: 'order_update' })).resolves.toBeUndefined();

    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.url.pathname).toBe('/v25.0/456/message_templates');
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ name: 'order_update' });
  });

  it('adds hsm_id to delete one template by id', async () => {
    const { wa, calls } = client([{ body: { success: true } }]);
    await wa.templates.delete({ name: 'order_update', id: '901' });
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      name: 'order_update',
      hsm_id: '901',
    });
  });

  it('throws UnexpectedResponseError when Meta answers success: false', async () => {
    const { wa } = client([{ body: { success: false } }]);
    await expect(wa.templates.delete({ name: 'order_update' })).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    );
  });

  it.each([
    ['an empty name', { name: '' }],
    ['a non-numeric id', { name: 'order_update', id: 'abc' }],
  ])('rejects %s before any request', async (_, input) => {
    const { wa, fetch } = client([]);
    await expect(wa.templates.delete(input)).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
