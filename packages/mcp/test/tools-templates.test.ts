import { LIMITS } from '@mynakit/cloud-api';
import type { FakeStoredTemplate } from '@mynakit/cloud-api/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { DRY_RUN_TEMPLATES } from '../src/dry-run.js';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness !== undefined) expectNoSecrets(harness.logs.lines);
  await harness?.close();
  harness = undefined;
});

const live = (options: Parameters<typeof startHarness>[0] = {}) =>
  startHarness({
    live: true,
    ...options,
    fake: { accessToken: TOKEN_CANARY, ...options.fake },
  });

async function call(h: Harness, name: string, args: Record<string, unknown> = {}) {
  const outcome = await h.call(name, args);
  expectNoSecrets(outcome.result);
  return outcome;
}

const BODY = { type: 'BODY', text: 'Your code is {{1}}.', example: { body_text: [['123456']] } };
const NEW_TEMPLATE = {
  name: 'delivery_notice',
  language: 'en_US',
  category: 'UTILITY',
  components: [BODY],
};

interface Row {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  parameter_format?: string;
  components?: unknown;
}
const rowsOf = (outcome: { structured: Record<string, unknown> | undefined }) =>
  (outcome.structured?.templates ?? []) as Row[];

describe('list_templates', () => {
  it('lists the four seeded templates of the dry run, without their components', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'list_templates');
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toMatchObject({ mode: 'dry_run', truncated: false });
    const rows = rowsOf(outcome);
    expect(rows.map((row) => row.name)).toEqual([
      'hello_world',
      'order_update',
      'seasonal_offer',
      'login_code',
    ]);
    expect(rows[0]).toEqual({
      id: DRY_RUN_TEMPLATES[0]?.id,
      name: 'hello_world',
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      parameter_format: 'POSITIONAL',
    });
    expect(rows.every((row) => !('components' in row))).toBe(true);
    expect(outcome.summary).toContain('4 templates');
    expect(outcome.summary).toContain('hello_world (en_US, APPROVED)');
  });

  it('includes the components when asked', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'list_templates', { includeComponents: true });
    const rows = rowsOf(outcome);
    expect(rows.map((row) => row.components)).toEqual(
      DRY_RUN_TEMPLATES.map((template) => template.components),
    );
  });

  it('includes the parameter format when Meta reports it, and get_template keeps it', async () => {
    harness = await startHarness();
    const rows = rowsOf(await call(harness, 'list_templates'));
    expect(rows.map((row) => row.parameter_format)).toEqual([
      'POSITIONAL',
      'POSITIONAL',
      'NAMED',
      'POSITIONAL',
    ]);
    const got = await call(harness, 'get_template', { id: DRY_RUN_TEMPLATES[2]?.id });
    expect(got.structured?.template).toMatchObject({ parameter_format: 'NAMED' });
    await harness.close();

    // A template Meta reports without the field gets a row without it.
    const { parameter_format: _, ...unformatted } = DRY_RUN_TEMPLATES[0] as FakeStoredTemplate;
    harness = await live({ fake: { templates: [unformatted as FakeStoredTemplate] } });
    const [row] = rowsOf(await call(harness, 'list_templates'));
    expect(row?.name).toBe('hello_world');
    expect(row).not.toHaveProperty('parameter_format');
  });

  it('stops at maxItems and says there are more', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'list_templates', { maxItems: 2 });
    expect(rowsOf(outcome).map((row) => row.name)).toEqual(['hello_world', 'order_update']);
    expect(outcome.structured).toMatchObject({ truncated: true });
    expect(outcome.summary).toContain('more exist');

    const exact = await call(harness, 'list_templates', { maxItems: 4 });
    expect(rowsOf(exact)).toHaveLength(4);
    expect(exact.structured).toMatchObject({ truncated: false });
  });

  it('defaults to 100 templates and follows pages to get them', async () => {
    const templates: FakeStoredTemplate[] = Array.from({ length: 120 }, (_, i) => ({
      id: String(500000000000000 + i),
      name: `template_${String(i).padStart(3, '0')}`,
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      components: [BODY],
    }));
    harness = await live({ fake: { templates, templatePageSize: 25 } });
    const outcome = await call(harness, 'list_templates');
    expect(rowsOf(outcome)).toHaveLength(100);
    expect(outcome.structured).toMatchObject({ truncated: true });
    const pages = harness.graph.requests.filter((r) => r.path.endsWith('/message_templates'));
    expect(pages.length).toBe(5);
    const all = await call(harness, 'list_templates', { maxItems: 120 });
    expect(rowsOf(all)).toHaveLength(120);
    expect(all.structured).toMatchObject({ truncated: false });
  });

  it('filters by name and by status', async () => {
    harness = await startHarness();
    const byName = await call(harness, 'list_templates', { name: 'order_update' });
    expect(rowsOf(byName).map((row) => row.name)).toEqual(['order_update']);
    const pending = await call(harness, 'list_templates', { status: 'PENDING' });
    expect(rowsOf(pending)).toEqual([]);
    expect(pending.summary).toContain('No templates found');
    const approved = await call(harness, 'list_templates', { status: 'APPROVED' });
    expect(rowsOf(approved)).toHaveLength(4);
  });

  it.each([
    ['maxItems 0', { maxItems: 0 }],
    ['maxItems past the ceiling', { maxItems: 1_001 }],
    ['a fractional maxItems', { maxItems: 1.5 }],
    ['an empty name', { name: '' }],
    ['includeComponents that is not a boolean', { includeComponents: 'yes' }],
  ])('refuses %s, with no request', async (_why, args) => {
    harness = await live();
    const outcome = await call(harness, 'list_templates', args);
    expect(outcome.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
  });
});

describe('get_template', () => {
  it('returns Meta’s template with its components and unknown fields', async () => {
    harness = await startHarness();
    const seed = DRY_RUN_TEMPLATES[2];
    const outcome = await call(harness, 'get_template', { id: seed?.id });
    expect(outcome.isError, outcome.summary).toBe(false);
    // The fake returns the two flags Meta sets on every template.
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      template: { ...seed, disable_ios_autofill: false, is_primary_device_delivery_only: false },
    });
    expect(outcome.summary).toContain('seasonal_offer (en_US) is APPROVED, category MARKETING');
  });

  it('answers an unknown id with a meta error', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'get_template', { id: '999' });
    expect(outcome.json).toMatchObject({ error: { kind: 'meta', retryable: false } });
  });

  it.each(['abc', '', '12 34', '../x'])('refuses the id %j, with no request', async (id) => {
    harness = await live();
    const outcome = await call(harness, 'get_template', { id });
    expect(outcome.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
  });
});

describe('create_template', () => {
  it('stores the template, which the next list shows', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'create_template', NEW_TEMPLATE);
    expect(outcome.isError, outcome.summary).toBe(false);
    const id = String(outcome.structured?.id);
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      id,
      status: 'PENDING',
      category: 'UTILITY',
    });
    expect(outcome.summary).toContain('delivery_notice (en_US) submitted');
    const stored = harness.graph.templates.find((template) => template.id === id);
    expect(stored).toMatchObject({ name: 'delivery_notice', components: [BODY] });
    const list = await call(harness, 'list_templates');
    expect(rowsOf(list).map((row) => row.name)).toContain('delivery_notice');
  });

  it('sends the optional fields and the fields Myna does not name as given', async () => {
    harness = await live();
    await call(harness, 'create_template', {
      ...NEW_TEMPLATE,
      category: 'MARKETING',
      allow_category_change: true,
      parameter_format: 'POSITIONAL',
      message_send_ttl_seconds: 3600,
    });
    expect(harness.graph.requests.at(-1)?.body).toEqual({
      ...NEW_TEMPLATE,
      category: 'MARKETING',
      allow_category_change: true,
      parameter_format: 'POSITIONAL',
      message_send_ttl_seconds: 3600,
    });
  });

  it('answers a repeated name and language with Meta’s error 100', async () => {
    harness = await startHarness();
    await call(harness, 'create_template', NEW_TEMPLATE);
    const again = await call(harness, 'create_template', NEW_TEMPLATE);
    expect(again.json).toMatchObject({
      error: { kind: 'meta', code: 100, category: 'permanent', retryable: false },
    });
    expect(harness.graph.templates.filter((t) => t.name === 'delivery_notice')).toHaveLength(1);
    expect((again.json as { error: { hint?: string } }).error.hint).toContain('edit_template');
  });

  it('lets the same name in another language through', async () => {
    harness = await startHarness();
    await call(harness, 'create_template', NEW_TEMPLATE);
    const other = await call(harness, 'create_template', { ...NEW_TEMPLATE, language: 'hi_IN' });
    expect(other.isError, other.summary).toBe(false);
  });

  it.each([
    ['an upper-case name', { ...NEW_TEMPLATE, name: 'Delivery_Notice' }],
    ['a name over the cap', { ...NEW_TEMPLATE, name: 'a'.repeat(LIMITS.templateName + 1) }],
    ['no components', { ...NEW_TEMPLATE, components: [] }],
    ['no language', { name: 'x', category: 'UTILITY', components: [BODY] }],
    [
      'a buttons component that is not last',
      {
        ...NEW_TEMPLATE,
        components: [{ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Ok' }] }, BODY],
      },
    ],
  ])('refuses %s, with no request', async (_why, args) => {
    harness = await live();
    const outcome = await call(harness, 'create_template', args);
    expect(outcome.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
  });

  it('says that a dropped connection leaves the outcome unknown, and to look before repeating', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'drop-connection' });
    const outcome = await call(harness, 'create_template', NEW_TEMPLATE);
    expect(outcome.json).toMatchObject({ error: { kind: 'network', tool: 'create_template' } });
    expect(outcome.summary).toContain('whether the template was created is unknown');
    expect(outcome.summary).toContain('list_templates');
    expect(harness.graph.requests).toHaveLength(1);
  });
});

describe('edit_template', () => {
  const NEW_COMPONENTS = [
    { type: 'BODY', text: 'Hello {{1}}, thanks for waiting.', example: { body_text: [['Asha']] } },
    { type: 'FOOTER', text: 'Myna' },
  ];

  it('replaces the components wholesale', async () => {
    harness = await startHarness();
    const seed = DRY_RUN_TEMPLATES[1];
    const outcome = await call(harness, 'edit_template', {
      id: seed?.id,
      components: NEW_COMPONENTS,
    });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toEqual({ mode: 'dry_run', id: seed?.id, edited: true });
    const stored = harness.graph.templates.find((template) => template.id === seed?.id);
    expect(stored?.components).toEqual(NEW_COMPONENTS);
    expect(harness.graph.requests.at(-1)?.body).toEqual({ components: NEW_COMPONENTS });
  });

  it('sends the category and the TTL when given', async () => {
    harness = await live();
    // The live fake starts with no templates: create the one to edit.
    const created = await call(harness, 'create_template', NEW_TEMPLATE);
    await call(harness, 'edit_template', {
      id: created.structured?.id,
      components: NEW_COMPONENTS,
      category: 'MARKETING',
      message_send_ttl_seconds: 600,
    });
    expect(harness.graph.requests.at(-1)?.body).toEqual({
      components: NEW_COMPONENTS,
      category: 'MARKETING',
      message_send_ttl_seconds: 600,
    });
  });

  it.each([
    ['no id', { components: NEW_COMPONENTS }],
    ['an id that is not digits', { id: 'abc', components: NEW_COMPONENTS }],
    ['no components', { id: '400000000000102' }],
    ['empty components', { id: '400000000000102', components: [] }],
  ])('refuses %s, with no request', async (_why, args) => {
    harness = await live();
    const outcome = await call(harness, 'edit_template', args);
    expect(outcome.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
  });

  it('answers an unknown id with a meta error', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'edit_template', { id: '999', components: NEW_COMPONENTS });
    expect(outcome.json).toMatchObject({ error: { kind: 'meta' } });
  });
});

describe('delete_template', () => {
  it('removes every language of a name', async () => {
    harness = await startHarness();
    await call(harness, 'create_template', NEW_TEMPLATE);
    await call(harness, 'create_template', { ...NEW_TEMPLATE, language: 'hi_IN' });
    const outcome = await call(harness, 'delete_template', { name: 'delivery_notice' });
    expect(outcome.structured).toEqual({ mode: 'dry_run', name: 'delivery_notice', deleted: true });
    expect(harness.graph.templates.some((t) => t.name === 'delivery_notice')).toBe(false);
    expect(outcome.summary).toContain('every language');
  });

  it('removes only the language with the given id', async () => {
    harness = await startHarness();
    const english = await call(harness, 'create_template', NEW_TEMPLATE);
    await call(harness, 'create_template', { ...NEW_TEMPLATE, language: 'hi_IN' });
    const id = String(english.structured?.id);
    const outcome = await call(harness, 'delete_template', { name: 'delivery_notice', id });
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      name: 'delivery_notice',
      id,
      deleted: true,
    });
    expect(
      harness.graph.templates.filter((t) => t.name === 'delivery_notice').map((t) => t.language),
    ).toEqual(['hi_IN']);
    const gone = await call(harness, 'get_template', { id });
    expect(gone.json).toMatchObject({ error: { kind: 'meta' } });
  });

  it('answers an unknown name with a meta error', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'delete_template', { name: 'no_such_template' });
    expect(outcome.json).toMatchObject({ error: { kind: 'meta', code: 100 } });
  });

  it.each([
    ['no name', {}],
    ['an empty name', { name: '' }],
    ['an id that is not digits', { name: 'x', id: 'abc' }],
  ])('refuses %s, with no request', async (_why, args) => {
    harness = await live();
    const outcome = await call(harness, 'delete_template', args);
    expect(outcome.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
  });
});

describe('without a business account id', () => {
  const CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['list_templates', {}],
    ['get_template', { id: '400000000000101' }],
    ['create_template', NEW_TEMPLATE],
    ['edit_template', { id: '400000000000101', components: [BODY] }],
    ['delete_template', { name: 'hello_world' }],
  ];

  it.each(CALLS)(
    '%s gives a config error naming the variable, with no request',
    async (tool, args) => {
      harness = await live({ server: { businessAccountId: undefined } });
      const outcome = await call(harness, tool, args);
      expect(outcome.json).toMatchObject({
        error: { kind: 'config', retryable: false, tool, mode: 'live' },
      });
      expect(outcome.summary).toContain('WHATSAPP_BUSINESS_ACCOUNT_ID');
      expect(harness.graph.requests).toEqual([]);
    },
  );
});

describe('Meta’s refusal', () => {
  it.each([
    ['list_templates', {}],
    ['get_template', { id: '400000000000101' }],
    ['create_template', NEW_TEMPLATE],
    ['edit_template', { id: '400000000000101', components: [BODY] }],
    ['delete_template', { name: 'hello_world' }],
  ] as const)('%s reports a meta error', async (tool, args) => {
    harness = await live();
    harness.graph.failNext({ kind: 'meta-error', status: 401, code: 190 });
    const outcome = await call(harness, tool, { ...args });
    expect(outcome.json).toMatchObject({
      error: { kind: 'meta', code: 190, category: 'auth', retryable: false, tool, mode: 'live' },
    });
    expect(outcome.json).not.toHaveProperty('error.deliveryUnknown');
    expect(harness.graph.requests).toHaveLength(1);
  });
});

describe('hints', () => {
  it('sets all four hints from the tool table, and marks the edit and both deletes destructive', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    const hintsOf = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
    const read = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    };
    const destroy = {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    };
    expect(hintsOf('list_templates')).toEqual(read);
    expect(hintsOf('get_template')).toEqual(read);
    expect(hintsOf('create_template')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(hintsOf('edit_template')).toEqual(destroy);
    expect(hintsOf('delete_template')).toEqual(destroy);
  });
});
