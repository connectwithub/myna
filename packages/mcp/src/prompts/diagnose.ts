import { classifyMetaError, type ErrorCategory, isKnownMetaErrorCode } from '@mynakit/cloud-api';
import * as z from 'zod';
import { CATEGORY_GUIDANCE, findErrorNote } from '../knowledge/error-notes.js';
import { definePrompt, type PromptResult } from '../registry.js';

/** The arguments of `diagnose_failed_send`. Prompt arguments are strings. */
export const DiagnoseFailedSendArgsSchema = z.object({
  code: z.string().regex(/^\d+$/).describe('Meta’s error code, digits only, e.g. 131047.'),
  subcode: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .describe('Meta’s error_subcode, when there is one.'),
  details: z.string().optional().describe('Meta’s error_data.details, when it sent them.'),
  tool: z.string().optional().describe('The tool that failed, e.g. send_template.'),
});

/** The arguments of `diagnose_failed_send`, as the prompt receives them. */
export type DiagnoseFailedSendArgs = z.output<typeof DiagnoseFailedSendArgsSchema>;

/** The tool calls that help with each category, with what each one shows. */
const NEXT_CALLS: Readonly<Record<ErrorCategory, ReadonlyArray<string>>> = {
  auth: [
    'doctor: checks the token’s shape, the ids and the access to the number and the templates, without sending anything',
    'get_phone_number: confirms that the token reaches this phone number',
  ],
  rate_limit: [
    'get_phone_number: shows the number’s quality rating and messaging limit',
    'doctor: confirms the configuration while you wait',
  ],
  template: [
    'list_templates: the name, language and status of each template',
    'get_template: the components and variables of one template, to match the parameters against',
  ],
  recipient: [
    'list_templates: an approved template, the only message allowed outside the 24-hour window',
    'get_phone_number: the number this server sends from, and its messaging limit',
  ],
  transient: ['doctor: confirms that Meta answers and the configuration is sound'],
  permanent: [
    'doctor: checks the ids and the token, the usual cause of a request Meta refuses',
    'get_phone_number: confirms the number this server sends from',
    'get_template: when the call used a template, its components and variables',
  ],
};

const RESEND_RULE =
  'A send that ended with delivery_unknown is never resent automatically: it may have reached Meta, so check the recipient’s chat or wait for a status webhook first. A Meta error like this one means nothing was sent.';

/** The text of the `diagnose_failed_send` message for these arguments. */
export function diagnoseText(args: DiagnoseFailedSendArgs): string {
  const code = Number(args.code);
  const subcode = args.subcode === undefined ? undefined : Number(args.subcode);
  const shown = subcode === undefined ? `${code}` : `${code}/${subcode}`;
  const { category, retryable } = classifyMetaError({ code });
  const guidance = CATEGORY_GUIDANCE[category];
  const known = isKnownMetaErrorCode(code);
  const note = findErrorNote(code, subcode);
  const tool = args.tool?.trim();

  const lines = [
    `A WhatsApp Cloud API call${tool ? ` (${tool})` : ''} failed with Meta error ${shown}.`,
  ];
  if (args.details !== undefined && args.details.trim() !== '') {
    lines.push(`Meta’s details: ${args.details.trim()}`);
  }
  lines.push(
    '',
    `Category: ${category}. In general: ${guidance.meaning}`,
    retryable
      ? 'Retryable: yes. The same call may succeed later; wait before trying again.'
      : 'Retryable: no. Repeating the same call will not help until the cause is fixed.',
    known
      ? `Myna’s table knows code ${code}.`
      : `Code ${code} is not in Myna’s table. Myna classifies an unknown code by the HTTP status when it has one, and otherwise as ${category}, the safe default: do not retry it blindly.`,
    '',
    note === undefined
      ? `What it means and its likely causes: Myna has no note on this code. Errors in the ${category} category mean: ${guidance.meaning}`
      : `What it means and its likely causes: ${note.title}. ${note.meaning}`,
    '',
    `What to do: ${note?.hint ?? guidance.whatToDo}`,
    '',
    'Next tool calls:',
    ...NEXT_CALLS[category].map((call) => `- ${call}`),
    '',
    RESEND_RULE,
    '',
    'Explain to the user what went wrong and what to change, then make the tool calls above that fit.',
  );
  return lines.join('\n');
}

/** `diagnose_failed_send`: explain a Meta error code and the next calls to make. */
export const diagnoseFailedSendPrompt = definePrompt({
  name: 'diagnose_failed_send',
  title: 'Diagnose a failed send',
  description:
    'Explain a Meta error code from a failed call: its category, whether to retry, what it means, the likely causes and the next tool calls.',
  args: DiagnoseFailedSendArgsSchema,
  get: (args): PromptResult => ({
    description: `Diagnose Meta error ${args.subcode === undefined ? args.code : `${args.code}/${args.subcode}`}`,
    messages: [{ role: 'user', content: { type: 'text', text: diagnoseText(args) } }],
  }),
});
