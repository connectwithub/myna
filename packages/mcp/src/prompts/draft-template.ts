import { LIMITS } from '@mynakit/cloud-api';
import * as z from 'zod';
import { definePrompt, type PromptResult } from '../registry.js';
import { limitsContent } from '../resources/index.js';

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

/** The arguments of `draft_template`, as the prompt receives them. */
export type DraftTemplateArgs = z.output<typeof DraftTemplateArgsSchema>;

/** The language a draft uses when the arguments name none. */
export const DRAFT_DEFAULT_LANGUAGE = 'en_US';

const CATEGORY_HINTS = {
  marketing:
    'MARKETING: promotions, offers, announcements, newsletters and invitations to come back. Users can stop marketing messages, and Meta limits how many each user receives.',
  utility:
    'UTILITY: about a transaction, account, order or request the user already started, such as a confirmation, a delivery update or an alert. It must not promote anything: Meta moves a utility template with promotional content to MARKETING.',
  authentication:
    'AUTHENTICATION: one-time passcodes only. Meta fixes the wording: the body takes add_security_recommendation instead of text, the footer may take code_expiration_minutes, and the buttons component holds one OTP button (copy code or one tap). No media, links or custom text.',
} as const satisfies Record<NonNullable<DraftTemplateArgs['category']>, string>;

/** The text of the `draft_template` message for these arguments. */
export function draftTemplateText(args: DraftTemplateArgs): string {
  const language = args.language ?? DRAFT_DEFAULT_LANGUAGE;
  const named = args.parameterFormat === 'named';
  const category =
    args.category === undefined
      ? `Choose the category that fits the purpose:\n${Object.values(CATEGORY_HINTS)
          .map((hint) => `- ${hint}`)
          .join('\n')}`
      : `Category: ${CATEGORY_HINTS[args.category]}`;
  const buttons =
    args.buttons === undefined || args.buttons.trim() === ''
      ? 'Buttons: add none unless the purpose needs them.'
      : `Buttons wanted: ${args.buttons.trim()}`;
  const variables = named
    ? 'Use named variables only, such as {{first_name}}: lowercase letters, digits and underscores. Set "parameter_format": "NAMED". Never mix named and positional variables in one template.'
    : 'Use positional variables only: {{1}}, {{2}}, … numbered from 1 in the order they appear. Set "parameter_format": "POSITIONAL". Never mix positional and named variables in one template.';
  const examples = named
    ? 'Give an example value for every variable: "example": { "body_text_named_params": [{ "param_name": "first_name", "example": "Asha" }] } on the body, and header_text_named_params on a text header with a variable.'
    : 'Give an example value for every variable: "example": { "body_text": [["Asha", "A-1042"]] } on the body (one inner list, one value per variable), and header_text on a text header with a variable.';

  return [
    `Draft a WhatsApp message template for this purpose: ${args.purpose}`,
    '',
    `Produce the input of the create_template tool in Meta’s wire format: { "name", "language": "${language}", "category", "parameter_format", "components" }, with the category in upper case.`,
    '',
    category,
    buttons,
    '',
    'Follow Meta’s template rules:',
    `1. Name: lowercase letters, digits and underscores only, at most ${LIMITS.templateName} characters, e.g. order_shipped. One name holds one template per language.`,
    `2. Variables: ${variables}`,
    `3. Examples: ${examples}`,
    '4. Components: one BODY (required, at most 1024 characters, not starting or ending with a variable); optionally one HEADER (TEXT of at most 60 characters, or IMAGE, VIDEO, DOCUMENT or LOCATION), one FOOTER (text only, at most 60 characters, no variables) and one BUTTONS component. The BUTTONS component comes last.',
    '5. Buttons: at most 10 in all (at most 2 URL buttons and 1 phone number button), each label at most 25 characters. Keep QUICK_REPLY buttons together. A URL button takes at most one variable, at the end of its URL (https://example.com/orders/{{1}}), with an example that is the full URL; button variables are numbered from 1 in each button.',
    '6. Before drafting, call list_templates with this name: if a template of that name already exists in this language, change it with edit_template rather than creating it again, which Meta refuses as a duplicate.',
    '7. Show the draft to the user and call create_template only after the user approves it. Meta reviews every new template; it is usable once its status is APPROVED.',
    '',
    'The limits resource below holds the caps Myna checks, including templateName.',
  ].join('\n');
}

/** `draft_template`: ask for a `create_template` input that follows Meta's template rules. */
export const draftTemplatePrompt = definePrompt({
  name: 'draft_template',
  title: 'Draft a message template',
  description:
    'Draft a create_template input in Meta’s wire format for a purpose, following Meta’s template rules, for the user to approve before it is submitted.',
  args: DraftTemplateArgsSchema,
  get: (args, ctx): PromptResult => ({
    description: `Draft a template: ${args.purpose}`,
    messages: [
      { role: 'user', content: { type: 'text', text: draftTemplateText(args) } },
      {
        role: 'user',
        content: {
          type: 'resource',
          resource: {
            uri: 'myna://limits',
            mimeType: 'application/json',
            text: JSON.stringify(limitsContent(ctx)),
          },
        },
      },
    ],
  }),
});
