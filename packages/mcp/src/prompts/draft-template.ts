import * as z from 'zod';
import { definePrompt } from '../registry.js';

/** The arguments of `draft_template`. Prompt arguments are strings. */
export const DraftTemplateArgsSchema = z.object({
  purpose: z
    .string()
    .min(1)
    .describe('What the template is for, e.g. "tell a customer their order has shipped".'),
  category: z
    .enum(['marketing', 'utility', 'authentication'])
    .optional()
    .describe('The template category: marketing, utility or authentication.'),
  language: z
    .string()
    .min(1)
    .optional()
    .describe('Language and locale code, e.g. en_US. Default en_US.'),
  parameterFormat: z
    .enum(['positional', 'named'])
    .optional()
    .describe('Variables as {{1}} (positional, the default) or {{first_name}} (named).'),
  buttons: z.string().optional().describe('The buttons you want, in your own words.'),
});

/** `draft_template`: ask for a `create_template` input that follows Meta's template rules. */
export const draftTemplatePrompt = definePrompt({
  name: 'draft_template',
  title: 'Draft a message template',
  description:
    'Draft a create_template input in Meta’s wire format for a purpose, following Meta’s template rules, for the user to approve before it is submitted.',
  args: DraftTemplateArgsSchema,
  get: async () => {
    throw new Error('not implemented yet');
  },
});
