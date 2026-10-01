import { BusinessProfileSchema, PhoneNumberInfoSchema } from '@mynakit/cloud-api';
import * as z from 'zod';
import { defineTool } from '../registry.js';

/** The output of `get_phone_number`. */
export const GetPhoneNumberOutputSchema = z.object({
  phoneNumber: PhoneNumberInfoSchema.describe(
    'The phone number as Meta reports it; fields Meta did not return are absent.',
  ),
});

/** `get_phone_number`: the number’s display number, verified name, quality and limits. */
export const getPhoneNumberTool = defineTool({
  name: 'get_phone_number',
  toolset: 'account',
  title: 'Get the phone number',
  description:
    'Read the phone number this server sends from: display number, verified name, quality rating, throughput and messaging limit. Reading is free.',
  input: z.strictObject({}),
  output: GetPhoneNumberOutputSchema,
  hints: 'read',
  sends: false,
  run: async (_input, ctx) => {
    const phoneNumber = await ctx.client.phoneNumber.get();
    const facts = [
      phoneNumber.display_phone_number,
      phoneNumber.verified_name === undefined
        ? undefined
        : `verified name ${phoneNumber.verified_name}`,
      phoneNumber.quality_rating === undefined
        ? undefined
        : `quality ${phoneNumber.quality_rating}`,
      phoneNumber.whatsapp_business_manager_messaging_limit === undefined
        ? undefined
        : `messaging limit ${phoneNumber.whatsapp_business_manager_messaging_limit}`,
    ].filter((fact) => fact !== undefined);
    return {
      structured: { phoneNumber },
      summary: `Phone number ${phoneNumber.id}${facts.length === 0 ? '' : `: ${facts.join(', ')}`}.`,
    };
  },
});

/** The output of `get_business_profile`. */
export const GetBusinessProfileOutputSchema = z.object({
  profile: BusinessProfileSchema.describe(
    'The business profile as Meta reports it; fields the profile has not set are absent.',
  ),
});

/** `get_business_profile`: the number’s business profile. */
export const getBusinessProfileTool = defineTool({
  name: 'get_business_profile',
  toolset: 'account',
  title: 'Get the business profile',
  description:
    'Read the business profile of this number: about text, address, description, email, vertical and websites. Reading is free; this server cannot change the profile.',
  input: z.strictObject({}),
  output: GetBusinessProfileOutputSchema,
  hints: 'read',
  sends: false,
  run: async (_input, ctx) => {
    const profile = await ctx.client.businessProfile.get();
    const fields = Object.keys(profile).filter(
      (field) =>
        field !== 'messaging_product' && profile[field as keyof typeof profile] !== undefined,
    );
    return {
      structured: { profile },
      summary:
        fields.length === 0
          ? 'The business profile has no fields set.'
          : `Business profile fields set: ${fields.join(', ')}.`,
    };
  },
});

/** The tools of the `account` toolset, in `TOOL_NAMES` order. */
export const accountTools = [getPhoneNumberTool, getBusinessProfileTool] as const;
