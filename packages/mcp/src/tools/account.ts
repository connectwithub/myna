import * as z from 'zod';
import { defineTool } from '../registry.js';

const pending = async (): Promise<never> => {
  throw new Error('not implemented yet');
};

/** `get_phone_number`: the number's display number, verified name, quality and limits. */
export const getPhoneNumberTool = defineTool({
  name: 'get_phone_number',
  toolset: 'account',
  title: 'Get the phone number',
  description:
    'Read the phone number this server sends from: display number, verified name, quality rating, throughput and messaging limit.',
  input: z.strictObject({}),
  output: z.object({}),
  hints: 'read',
  sends: false,
  run: pending,
});

/** `get_business_profile`: the number's business profile. */
export const getBusinessProfileTool = defineTool({
  name: 'get_business_profile',
  toolset: 'account',
  title: 'Get the business profile',
  description:
    'Read the business profile of this number: about text, address, description, email, vertical and websites.',
  input: z.strictObject({}),
  output: z.object({}),
  hints: 'read',
  sends: false,
  run: pending,
});

/** The tools of the `account` toolset, in `TOOL_NAMES` order. */
export const accountTools = [getPhoneNumberTool, getBusinessProfileTool] as const;
