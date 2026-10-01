import { z } from 'zod';
import { MynaError, UnexpectedResponseError } from '../errors/errors.js';
import { type SuccessResponse, SuccessResponseSchema } from '../schemas/common.js';
import {
  type CreatedTemplate,
  type CreateTemplateInput,
  CreateTemplateRequestSchema,
  CreateTemplateResponseSchema,
  type EditTemplateInput,
  EditTemplateRequestSchema,
  type MessageTemplate,
  MessageTemplateSchema,
  TemplateListPageSchema,
} from '../schemas/templates.js';
import type { GraphTransport } from '../transport/transport.js';
import { parseOrThrow } from './shared.js';

/** Options for {@link TemplatesApi.list}. */
export interface ListTemplatesOptions {
  /** Templates per page (Meta's `limit`). Meta picks the page size when omitted. */
  limit?: number | undefined;
  /** Only templates in this review status, e.g. `APPROVED` (Meta's `status` filter). */
  status?: string | undefined;
  /** Only templates with this name (Meta's `name` filter). */
  name?: string | undefined;
  /**
   * Template fields to request on top of the ones {@link MessageTemplate}
   * needs, e.g. `['quality_score', 'rejected_reason']`. Naming any field makes
   * Meta return only the named ones, so Myna adds `id`, `name`, `language`,
   * `status`, `category` and `components`. Without `fields`, no field list is
   * sent and Meta returns its default fields. Ask only for fields the configured
   * Graph version knows: one unknown field fails the whole request.
   */
  fields?: ReadonlyArray<string> | undefined;
  /** Stop, without an error, after this many pages. Default: follow every page. */
  maxPages?: number | undefined;
}

/** What {@link TemplatesApi.delete} removes. */
export interface DeleteTemplateInput {
  /** Template name. Alone, it deletes the template in every language. */
  name: string;
  /** Id of one template under `name`: delete only that one language. */
  id?: string | undefined;
}

/** The fields {@link MessageTemplateSchema} requires, added to any field list a caller sends. */
const TEMPLATE_FIELDS = ['id', 'name', 'language', 'status', 'category', 'components'] as const;

const TemplateIdSchema = z.string().regex(/^\d+$/, 'expected a numeric template id');

const ListTemplatesOptionsSchema = z.object({
  limit: z.number().int().positive().optional(),
  status: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  fields: z.array(z.string().trim().min(1)).optional(),
  maxPages: z.number().int().positive().optional(),
});

const DeleteTemplateInputSchema = z.object({
  name: z.string().min(1),
  id: TemplateIdSchema.optional(),
});

/**
 * Message templates of one WhatsApp Business Account: list, read, create, edit
 * and delete. Needs the client's `businessAccountId`; every method throws a
 * `MynaError` before any request when it is missing.
 *
 * ```ts
 * for await (const template of wa.templates.list({ status: 'APPROVED' })) {
 *   console.log(template.name, template.language);
 * }
 * ```
 */
export class TemplatesApi {
  readonly #transport: GraphTransport;
  readonly #businessAccountId: string | undefined;

  /** Created by `CloudApiClient`; use `client.templates`. */
  constructor(transport: GraphTransport, businessAccountId: string | undefined) {
    this.#transport = transport;
    this.#businessAccountId = businessAccountId;
  }

  /**
   * Every template of the business account, oldest first, fetched page by page
   * as the loop asks for more. Each page after the first follows the previous
   * page's `paging.cursors.after`, until a page has no `paging.next`.
   *
   * Options are checked when `list` is called, so bad options throw
   * `ValidationError` at once, before any request. A page whose `after` cursor
   * was already followed throws `UnexpectedResponseError` instead of looping.
   */
  list(options: ListTemplatesOptions = {}): AsyncGenerator<MessageTemplate, void, undefined> {
    const businessAccountId = this.#requireBusinessAccount();
    const { maxPages, fields, ...filters } = parseOrThrow(
      ListTemplatesOptionsSchema,
      options,
      'Invalid template list options',
    );
    return this.#pages(
      `/${encodeURIComponent(businessAccountId)}/message_templates`,
      {
        ...filters,
        fields:
          fields === undefined
            ? undefined
            : [...new Set([...TEMPLATE_FIELDS, ...fields])].join(','),
      },
      maxPages,
    );
  }

  /** One template by id, with Meta's default fields. */
  async get(id: string): Promise<MessageTemplate> {
    this.#requireBusinessAccount();
    const templateId = parseOrThrow(TemplateIdSchema, id, 'Invalid template id');
    return this.#transport.request({
      method: 'GET',
      path: `/${encodeURIComponent(templateId)}`,
      schema: MessageTemplateSchema,
      idempotent: true,
    });
  }

  /**
   * Submit a new template for review. The name must be lowercase letters,
   * digits and underscores, and a buttons component must come last; Meta's
   * review checks everything else.
   *
   * Not retried after a dropped connection: if Meta created the template, a
   * repeat fails as a duplicate (`PermanentError`, code 100), which would hide
   * the success. List or get the template to find out.
   */
  async create(input: CreateTemplateInput): Promise<CreatedTemplate> {
    const businessAccountId = this.#requireBusinessAccount();
    const body = parseOrThrow(CreateTemplateRequestSchema, input, 'Invalid template');
    return this.#transport.request({
      method: 'POST',
      path: `/${encodeURIComponent(businessAccountId)}/message_templates`,
      body,
      schema: CreateTemplateResponseSchema,
      idempotent: false,
    });
  }

  /**
   * Replace a template's components, and its category when given. Meta
   * replaces the components wholesale, so send the complete list: read the
   * template with {@link TemplatesApi.get}, change what you need and send every
   * component back. Fields Myna does not model are sent as they are.
   */
  async edit(id: string, input: EditTemplateInput): Promise<void> {
    this.#requireBusinessAccount();
    const templateId = parseOrThrow(TemplateIdSchema, id, 'Invalid template id');
    const body = parseOrThrow(EditTemplateRequestSchema, input, 'Invalid template edit');
    const path = `/${encodeURIComponent(templateId)}`;
    const response = await this.#transport.request({
      method: 'POST',
      path,
      body,
      schema: SuccessResponseSchema,
      idempotent: true,
    });
    expectSuccess(response, `POST ${path}`);
  }

  /**
   * Delete a template by name in every language, or, with `id`, only the
   * template with that id. Messages already sent are not affected.
   */
  async delete(input: DeleteTemplateInput): Promise<void> {
    const businessAccountId = this.#requireBusinessAccount();
    const { name, id } = parseOrThrow(DeleteTemplateInputSchema, input, 'Invalid template delete');
    const path = `/${encodeURIComponent(businessAccountId)}/message_templates`;
    const response = await this.#transport.request({
      method: 'DELETE',
      path,
      query: { name, hsm_id: id },
      schema: SuccessResponseSchema,
      idempotent: true,
    });
    expectSuccess(response, `DELETE ${path}`);
  }

  async *#pages(
    path: string,
    query: Record<string, string | number | undefined>,
    maxPages: number | undefined,
  ): AsyncGenerator<MessageTemplate, void, undefined> {
    const followed = new Set<string>();
    let after: string | undefined;
    for (let page = 1; ; page++) {
      const body = await this.#transport.request({
        method: 'GET',
        path,
        query: { ...query, after },
        schema: TemplateListPageSchema,
        idempotent: true,
      });
      const hasNext = body.paging?.next !== undefined;
      const cursor = body.paging?.cursors?.after;
      if (hasNext && cursor === undefined) {
        throw new UnexpectedResponseError(
          `GET ${path} page ${page} has a next link but no after cursor`,
          { httpStatus: 200, responseBody: body },
        );
      }
      if (hasNext && cursor !== undefined && followed.has(cursor)) {
        throw new UnexpectedResponseError(
          `GET ${path} page ${page} repeated an after cursor that was already followed; stopping instead of looping`,
          { httpStatus: 200, responseBody: body },
        );
      }

      yield* body.data;

      if (!hasNext || cursor === undefined || page === maxPages) return;
      followed.add(cursor);
      after = cursor;
    }
  }

  #requireBusinessAccount(): string {
    if (!this.#businessAccountId) {
      throw new MynaError(
        'Template management needs the businessAccountId client option (the WhatsApp Business Account id)',
        { retryable: false },
      );
    }
    return this.#businessAccountId;
  }
}

/** Meta answered 200 but said the change did not happen. */
function expectSuccess(response: SuccessResponse, label: string): void {
  if (response.success !== true) {
    throw new UnexpectedResponseError(`${label} answered success: false`, {
      httpStatus: 200,
      responseBody: response,
    });
  }
}
