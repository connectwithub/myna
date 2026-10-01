import {
  CreateTemplateRequestSchema,
  EditTemplateRequestSchema,
  LIMITS,
  type MessageTemplate,
  MessageTemplateSchema,
  NetworkError,
} from '@mynakit/cloud-api';
import * as z from 'zod';
import type { ToolContext } from '../context.js';
import { MYNA_MCP_DEFAULTS } from '../defaults.js';
import { defineTool } from '../registry.js';
import { ToolFailure } from '../results.js';

/** The most templates one `list_templates` call may ask for. */
const LIST_TEMPLATES_CEILING = 1_000;

const templateIdField = z
  .string()
  .regex(/^\d+$/, 'expected a numeric template id')
  .describe('Template id (digits), as list_templates and create_template return it.');

/**
 * The template tools work on the business account. Without its id there is
 * nothing to call, so the tool says which variable to set instead of sending a request.
 */
function requireBusinessAccount(ctx: ToolContext): void {
  if (!ctx.client.businessAccountId) {
    throw new ToolFailure(
      'config',
      'The template tools need the WhatsApp Business Account id: set WHATSAPP_BUSINESS_ACCOUNT_ID (or --business-account-id) and restart the server.',
    );
  }
}

// ---------------------------------------------------------------------------
// list_templates
// ---------------------------------------------------------------------------

/** The input of `list_templates`. */
export const ListTemplatesInputSchema = z.object({
  name: z.string().min(1).optional().describe('Only templates with exactly this name.'),
  status: z
    .string()
    .min(1)
    .optional()
    .describe('Only templates in this review status, e.g. APPROVED, PENDING, REJECTED or PAUSED.'),
  maxItems: z
    .number()
    .int()
    .min(1)
    .max(LIST_TEMPLATES_CEILING)
    .optional()
    .describe(
      `The most templates to return, 1 to ${LIST_TEMPLATES_CEILING}; the default is ${MYNA_MCP_DEFAULTS.listTemplatesMaxItems}. When more exist, truncated is true.`,
    ),
  includeComponents: z
    .boolean()
    .optional()
    .describe(
      'Include each template’s header, body, footer and buttons, which makes the result much longer. Default false.',
    ),
});

/** One template in the output of `list_templates`. */
const TemplateRowSchema = z.object({
  id: z.string().describe('The template id; each language of a name has its own.'),
  name: z.string().describe('The template name, shared by its languages.'),
  language: z.string().describe('Language and locale code, e.g. en_US.'),
  status: z.string().describe('Review status, e.g. APPROVED, PENDING, REJECTED or PAUSED.'),
  category: z.string().describe('UTILITY, MARKETING or AUTHENTICATION.'),
  parameter_format: z
    .string()
    .optional()
    .describe(
      'POSITIONAL ({{1}}) or NAMED ({{first_name}}) variables; present when Meta reports it.',
    ),
  components: MessageTemplateSchema.shape.components
    .optional()
    .describe('Header, body, footer and buttons; present only with includeComponents.'),
});

/** The output of `list_templates`. */
export const ListTemplatesOutputSchema = z.object({
  templates: z.array(TemplateRowSchema).describe('The templates, oldest first.'),
  truncated: z.boolean().describe('True when more templates exist than were returned.'),
});

function templateRow(template: MessageTemplate, includeComponents: boolean) {
  return {
    id: template.id,
    name: template.name,
    language: template.language,
    status: template.status,
    category: template.category,
    ...(template.parameter_format === undefined
      ? {}
      : { parameter_format: template.parameter_format }),
    ...(includeComponents ? { components: template.components } : {}),
  };
}

/** `list_templates`: the business account’s templates. */
export const listTemplatesTool = defineTool({
  name: 'list_templates',
  toolset: 'templates',
  title: 'List templates',
  description:
    'List the business account’s message templates with their id, language, status, category and parameter format, optionally filtered by name or status. Reading is free; ask for components only when you need the wording.',
  input: ListTemplatesInputSchema,
  output: ListTemplatesOutputSchema,
  hints: 'read',
  sends: false,
  run: async (input, ctx) => {
    requireBusinessAccount(ctx);
    const maxItems = input.maxItems ?? MYNA_MCP_DEFAULTS.listTemplatesMaxItems;
    const includeComponents = input.includeComponents === true;
    const templates = [];
    let truncated = false;
    for await (const template of ctx.client.templates.list({
      name: input.name,
      status: input.status,
    })) {
      if (templates.length === maxItems) {
        truncated = true;
        break;
      }
      templates.push(templateRow(template, includeComponents));
    }
    const names = templates.map((t) => `${t.name} (${t.language}, ${t.status})`).join('; ');
    const count = `${templates.length} ${templates.length === 1 ? 'template' : 'templates'}`;
    const more = truncated ? ', more exist than maxItems allows' : '';
    return {
      structured: { templates, truncated },
      summary: names === '' ? 'No templates found.' : `${count}${more}: ${names}.`,
    };
  },
});

// ---------------------------------------------------------------------------
// get_template
// ---------------------------------------------------------------------------

/** The input of `get_template`. */
export const GetTemplateInputSchema = z.object({ id: templateIdField });

/** The output of `get_template`. */
export const GetTemplateOutputSchema = z.object({
  template: MessageTemplateSchema.describe(
    'The template as Meta reports it, components included; fields Myna does not model are kept.',
  ),
});

/** `get_template`: one template by id. */
export const getTemplateTool = defineTool({
  name: 'get_template',
  toolset: 'templates',
  title: 'Get a template',
  description:
    'Read one message template by id, components included. Use it before edit_template, which needs the complete component list; reading is free.',
  input: GetTemplateInputSchema,
  output: GetTemplateOutputSchema,
  hints: 'read',
  sends: false,
  run: async (input, ctx) => {
    requireBusinessAccount(ctx);
    const template = await ctx.client.templates.get(input.id);
    return {
      structured: { template },
      summary: `Template ${template.name} (${template.language}) is ${template.status}, category ${template.category}.`,
    };
  },
});

// ---------------------------------------------------------------------------
// create_template
// ---------------------------------------------------------------------------

const createShape = CreateTemplateRequestSchema.shape;

/**
 * The input of `create_template`: Meta’s request body, as cloud-api’s
 * `CreateTemplateRequestSchema` has it. Fields it does not name pass through.
 */
export const CreateTemplateInputSchema = CreateTemplateRequestSchema.extend({
  name: createShape.name.describe(
    `Lowercase letters, digits and underscores, at most ${LIMITS.templateName} characters. One name holds one template per language.`,
  ),
  language: createShape.language.describe('Language and locale code, e.g. en_US.'),
  category: createShape.category.describe('UTILITY, MARKETING or AUTHENTICATION.'),
  allow_category_change: createShape.allow_category_change.describe(
    'Let Meta assign the category its guidelines call for, instead of rejecting a miscategorised template.',
  ),
  parameter_format: createShape.parameter_format.describe(
    'POSITIONAL ({{1}}, the default) or NAMED ({{first_name}}) variables. Never mix them in one template.',
  ),
  components: createShape.components.describe(
    'Header, body, footer and buttons in Meta’s wire format, with the BUTTONS component last. Give an example value for every variable.',
  ),
});

/** The output of `create_template`. */
export const CreateTemplateOutputSchema = z.object({
  id: z.string().describe('The new template’s id.'),
  status: z.string().describe('Usually PENDING while Meta reviews the template.'),
  category: z
    .string()
    .describe('The category Meta assigned, which can differ from the one asked for.'),
});

/** `create_template`: submit a new template for review. */
export const createTemplateTool = defineTool({
  name: 'create_template',
  toolset: 'templates',
  title: 'Create a template',
  description:
    'Submit a new message template in Meta’s wire format for review; it cannot be sent until Meta approves it. Check list_templates for the name first, and edit an existing template instead of creating it again.',
  input: CreateTemplateInputSchema,
  output: CreateTemplateOutputSchema,
  hints: 'write',
  sends: false,
  run: async (input, ctx) => {
    requireBusinessAccount(ctx);
    try {
      const created = await ctx.client.templates.create(input);
      return {
        structured: { id: created.id, status: created.status, category: created.category },
        summary: `Template ${input.name} (${input.language}) submitted as ${created.id}, status ${created.status}, category ${created.category}.`,
      };
    } catch (error) {
      if (error instanceof NetworkError) {
        // Not retried by the client: the request may have created the template.
        throw new ToolFailure(
          'network',
          'The Graph API did not answer, so whether the template was created is unknown.',
          {
            hint: 'Check list_templates for this name before creating it again: a repeat after a successful create fails as a duplicate.',
            cause: error,
          },
        );
      }
      throw error;
    }
  },
});

// ---------------------------------------------------------------------------
// edit_template
// ---------------------------------------------------------------------------

const editShape = EditTemplateRequestSchema.shape;

/**
 * The input of `edit_template`: the template’s id and Meta’s edit body, as
 * cloud-api’s `EditTemplateRequestSchema` has it. Fields it does not name pass through.
 */
export const EditTemplateInputSchema = EditTemplateRequestSchema.extend({
  id: templateIdField,
  components: editShape.components.describe(
    'Every component of the edited template in Meta’s wire format, with the BUTTONS component last. Meta replaces the components wholesale, so anything left out is removed.',
  ),
  category: editShape.category.describe(
    'A new category. Meta does not change the category of an approved template.',
  ),
  message_send_ttl_seconds: editShape.message_send_ttl_seconds.describe(
    'How long Meta keeps trying to deliver a message sent from this template, in seconds.',
  ),
});

/** The output of `edit_template`. */
export const EditTemplateOutputSchema = z.object({
  id: z.string().describe('The template that was edited.'),
  edited: z.literal(true).describe('Meta accepted the edit.'),
});

/** `edit_template`: replace a template’s components. */
export const editTemplateTool = defineTool({
  name: 'edit_template',
  toolset: 'templates',
  title: 'Edit a template',
  description:
    'Replace a template’s components wholesale: send the complete list, taken from get_template and changed, because anything left out is removed. An approved template goes back to review, and Meta limits how often it can be edited.',
  input: EditTemplateInputSchema,
  output: EditTemplateOutputSchema,
  hints: 'destroy',
  sends: false,
  run: async (input, ctx) => {
    requireBusinessAccount(ctx);
    const { id, ...body } = input;
    await ctx.client.templates.edit(id, body);
    return {
      structured: { id, edited: true as const },
      summary: `Template ${id} edited; Meta reviews an approved template again before it can be sent.`,
    };
  },
});

// ---------------------------------------------------------------------------
// delete_template
// ---------------------------------------------------------------------------

/** The input of `delete_template`. */
export const DeleteTemplateInputSchema = z.object({
  name: z
    .string()
    .min(1)
    .describe('The template name. On its own it deletes the template in every language.'),
  id: templateIdField
    .optional()
    .describe('Id of one template under this name: delete only that language.'),
});

/** The output of `delete_template`. */
export const DeleteTemplateOutputSchema = z.object({
  name: z.string().describe('The template name.'),
  id: z.string().optional().describe('The template id, when only one language was deleted.'),
  deleted: z.literal(true).describe('Meta confirmed the delete.'),
});

/** `delete_template`: delete a template by name, in every language or one. */
export const deleteTemplateTool = defineTool({
  name: 'delete_template',
  toolset: 'templates',
  title: 'Delete a template',
  description:
    'Delete a message template by name in every language, or only the language with the given id. It cannot be undone; messages already sent are not affected.',
  input: DeleteTemplateInputSchema,
  output: DeleteTemplateOutputSchema,
  hints: 'destroy',
  sends: false,
  run: async (input, ctx) => {
    requireBusinessAccount(ctx);
    await ctx.client.templates.delete({ name: input.name, id: input.id });
    const scope = input.id === undefined ? 'in every language' : `(id ${input.id})`;
    return {
      structured: {
        name: input.name,
        ...(input.id === undefined ? {} : { id: input.id }),
        deleted: true as const,
      },
      summary: `Deleted template ${input.name} ${scope}.`,
    };
  },
});

/** The tools of the `templates` toolset, in `TOOL_NAMES` order. */
export const templateTools = [
  listTemplatesTool,
  getTemplateTool,
  createTemplateTool,
  editTemplateTool,
  deleteTemplateTool,
] as const;
