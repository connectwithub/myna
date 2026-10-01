import * as z from 'zod';
import { defineTool } from '../registry.js';

const pending = async (): Promise<never> => {
  throw new Error('not implemented yet');
};

/** `list_templates`: the business account's templates. */
export const listTemplatesTool = defineTool({
  name: 'list_templates',
  toolset: 'templates',
  title: 'List templates',
  description:
    'List the business account’s message templates with their status and category, optionally filtered by name or status.',
  input: z.object({}),
  output: z.object({}),
  hints: 'read',
  sends: false,
  run: pending,
});

/** `get_template`: one template by id. */
export const getTemplateTool = defineTool({
  name: 'get_template',
  toolset: 'templates',
  title: 'Get a template',
  description: 'Read one message template by id, components included.',
  input: z.object({}),
  output: z.object({}),
  hints: 'read',
  sends: false,
  run: pending,
});

/** `create_template`: submit a new template for review. */
export const createTemplateTool = defineTool({
  name: 'create_template',
  toolset: 'templates',
  title: 'Create a template',
  description:
    'Submit a new message template in Meta’s wire format for review. Check list_templates for the name first; edit an existing template instead of creating it again.',
  input: z.object({}),
  output: z.object({}),
  hints: 'write',
  sends: false,
  run: pending,
});

/** `edit_template`: replace a template's components. */
export const editTemplateTool = defineTool({
  name: 'edit_template',
  toolset: 'templates',
  title: 'Edit a template',
  description:
    'Replace a template’s components wholesale; an approved template goes back to review.',
  input: z.object({}),
  output: z.object({}),
  hints: 'destroy',
  sends: false,
  run: pending,
});

/** `delete_template`: delete a template by name, in every language or one. */
export const deleteTemplateTool = defineTool({
  name: 'delete_template',
  toolset: 'templates',
  title: 'Delete a template',
  description: 'Delete a template by name in every language, or one language by id.',
  input: z.object({}),
  output: z.object({}),
  hints: 'destroy',
  sends: false,
  run: pending,
});

/** The tools of the `templates` toolset, in `TOOL_NAMES` order. */
export const templateTools = [
  listTemplatesTool,
  getTemplateTool,
  createTemplateTool,
  editTemplateTool,
  deleteTemplateTool,
] as const;
