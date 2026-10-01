import * as z from 'zod';
import { definePrompt } from '../registry.js';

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

/** `diagnose_failed_send`: explain a Meta error code and the next calls to make. */
export const diagnoseFailedSendPrompt = definePrompt({
  name: 'diagnose_failed_send',
  title: 'Diagnose a failed send',
  description:
    'Explain a Meta error code from a failed call: its category, whether to retry, what it means, the likely causes and the next tool calls.',
  args: DiagnoseFailedSendArgsSchema,
  get: async () => {
    throw new Error('not implemented yet');
  },
});
