import { CreateTemplateRequestSchema, EditTemplateRequestSchema } from '../../schemas/templates.js';
import {
  type FakeContext,
  type FakeRoute,
  type FakeStoredTemplate,
  sendInvalidParameter,
  sendJson,
  sendUnsupported,
  withTemplateFlags,
  zodDetails,
} from '../state.js';

/** Fields an edit cannot change: the template's identity and its review status. */
const FIXED_ON_EDIT = new Set(['id', 'name', 'language', 'status']);

/**
 * `GET /{business-account-id}/message_templates`: one page of the stored
 * templates, oldest first. `name` keeps exact matches, `status` keeps any of a
 * comma-separated list, `limit` sets the page size (default
 * `state.templatePageSize`) and `fields` picks the fields returned. Cursors name
 * the first and last template of the page, so deleting the template a cursor
 * names invalidates it, as Meta documents.
 */
function list({ state, req, res }: FakeContext): void {
  const query = req.url.searchParams;
  const limitParam = query.get('limit');
  const limit = limitParam === null ? state.templatePageSize : Number(limitParam);
  if (!Number.isInteger(limit) || limit < 1) {
    sendInvalidParameter(res, 'limit: expected a positive integer');
    return;
  }
  const name = query.get('name');
  const statuses = query
    .get('status')
    ?.split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s !== '');
  const matching = state.templates.filter(
    (t) =>
      (name === null || t.name === name) &&
      (statuses === undefined || statuses.includes(t.status.toUpperCase())),
  );

  const afterParam = query.get('after');
  let start = 0;
  if (afterParam !== null) {
    const id = decodeCursor(afterParam);
    const index = matching.findIndex((t) => t.id === id);
    if (index === -1) {
      sendInvalidParameter(res, 'after: the cursor does not point at a template');
      return;
    }
    start = index + 1;
  }

  const page = matching.slice(start, start + limit);
  const first = page[0];
  const last = page.at(-1);
  if (first === undefined || last === undefined) {
    sendJson(res, 200, { data: [] });
    return;
  }
  const fields = query.get('fields');
  const after = encodeCursor(last.id);
  const paging: Record<string, unknown> = {
    cursors: { before: encodeCursor(first.id), after },
  };
  if (start + limit < matching.length) {
    const next = new URL(req.url);
    next.searchParams.set('after', after);
    paging.next = next.href;
  }
  sendJson(res, 200, { data: page.map((t) => project(t, fields)), paging });
}

/** `GET /{template-id}`: the stored template, or the fields `fields` names. */
function get({ state, req, res }: FakeContext): void {
  const template = findTemplate(state.templates, req.params.templateId);
  if (!template) {
    sendUnsupported(res, req.method, req.params.templateId);
    return;
  }
  sendJson(res, 200, project(template, req.url.searchParams.get('fields')));
}

/**
 * `POST /{business-account-id}/message_templates`: validate with the client's
 * schema, refuse a second template with the same name and language, store the
 * new one as `PENDING` with the given category.
 */
function create({ state, req, res }: FakeContext): void {
  const parsed = CreateTemplateRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendInvalidParameter(res, zodDetails(parsed.error));
    return;
  }
  const { name, language, category } = parsed.data;
  if (state.templates.some((t) => t.name === name && t.language === language)) {
    sendInvalidParameter(
      res,
      `Content in this language already exists: template ${name} already has ${language} content`,
    );
    return;
  }

  const id = state.newObjectId('template');
  const template = withTemplateFlags({
    ...structuredClone(parsed.data),
    id,
    status: 'PENDING',
    parameter_format: (parsed.data.parameter_format ?? 'POSITIONAL').toUpperCase(),
  });
  // A request option, not part of the stored template.
  delete template.allow_category_change;
  state.templates.push(template);
  sendJson(res, 200, { id, status: template.status, category });
}

/**
 * `POST /{template-id}`: replace the stored components with the given list
 * wholesale, and any other field the body names (such as `category`), except
 * the template's identity and status.
 */
function edit({ state, req, res }: FakeContext): void {
  const template = findTemplate(state.templates, req.params.templateId);
  if (!template) {
    sendUnsupported(res, req.method, req.params.templateId);
    return;
  }
  const parsed = EditTemplateRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendInvalidParameter(res, zodDetails(parsed.error));
    return;
  }
  for (const [field, value] of Object.entries(structuredClone(parsed.data))) {
    if (!FIXED_ON_EDIT.has(field)) template[field] = value;
  }
  sendJson(res, 200, { success: true });
}

/**
 * `DELETE /{business-account-id}/message_templates?name=…[&hsm_id=…]`: remove
 * every language of the name, or only the template with that id.
 */
function remove({ state, req, res }: FakeContext): void {
  const name = req.url.searchParams.get('name');
  const id = req.url.searchParams.get('hsm_id');
  if (name === null || name === '') {
    sendInvalidParameter(res, 'name: a template name is required');
    return;
  }
  const doomed = state.templates.filter((t) => t.name === name && (id === null || t.id === id));
  if (doomed.length === 0) {
    sendInvalidParameter(
      res,
      id === null ? `No template named ${name}` : `No template ${id} named ${name}`,
    );
    return;
  }
  for (const template of doomed) state.templates.splice(state.templates.indexOf(template), 1);
  sendJson(res, 200, { success: true });
}

function findTemplate(
  templates: ReadonlyArray<FakeStoredTemplate>,
  id: string | undefined,
): FakeStoredTemplate | undefined {
  return templates.find((t) => t.id === id);
}

/** A copy of the template, cut down to `id` plus the top-level fields in a Graph `fields` list. */
function project(template: FakeStoredTemplate, fields: string | null): Record<string, unknown> {
  const copy = structuredClone(template);
  if (fields === null) return copy;
  const wanted = new Set(fields.split(',').map((f) => f.trim().split(/[{.]/)[0]));
  return Object.fromEntries(
    Object.entries(copy).filter(([field]) => field === 'id' || wanted.has(field)),
  );
}

function encodeCursor(templateId: string): string {
  return Buffer.from(`template:${templateId}`).toString('base64url');
}

function decodeCursor(cursor: string): string | undefined {
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  return text.startsWith('template:') ? text.slice('template:'.length) : undefined;
}

/**
 * Template routes: list, create and delete on `/{business-account-id}/message_templates`,
 * read and edit by template id. Templates live in `state.templates`.
 */
export const templateRoutes: ReadonlyArray<FakeRoute> = [
  { method: 'GET', path: '/:businessAccountId/message_templates', handler: list },
  { method: 'POST', path: '/:businessAccountId/message_templates', handler: create },
  { method: 'DELETE', path: '/:businessAccountId/message_templates', handler: remove },
  { method: 'GET', path: '/:templateId', handler: get },
  { method: 'POST', path: '/:templateId', handler: edit },
];
