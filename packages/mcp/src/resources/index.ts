import { defineResource, type ResourceDefinition } from '../registry.js';

const pending = async (): Promise<never> => {
  throw new Error('not implemented yet');
};

/** `myna://phone-number`: the phone number's record. */
export const phoneNumberResource = defineResource({
  uri: 'myna://phone-number',
  name: 'phone-number',
  title: 'Phone number',
  description:
    'The phone number this server sends from: display number, verified name, quality rating, throughput and messaging limit.',
  listed: () => true,
  read: pending,
});

/** `myna://business-profile`: the number's business profile. */
export const businessProfileResource = defineResource({
  uri: 'myna://business-profile',
  name: 'business-profile',
  title: 'Business profile',
  description: 'The business profile of this number.',
  listed: () => true,
  read: pending,
});

/** `myna://templates`: every template with its components; listed only with a business account id. */
export const templatesResource = defineResource({
  uri: 'myna://templates',
  name: 'templates',
  title: 'Message templates',
  description: 'Every message template of the business account, with its components.',
  listed: (ctx) => ctx.client.businessAccountId !== undefined,
  read: pending,
});

/** `myna://errors`: the error categories and every code Myna's table knows, with notes. */
export const errorsResource = defineResource({
  uri: 'myna://errors',
  name: 'errors',
  title: 'Meta error codes',
  description:
    'The six error categories with what they mean and what to do, and every Meta error code Myna classifies, with notes.',
  listed: () => true,
  read: pending,
});

/** `myna://limits`: the length, count and media caps. */
export const limitsResource = defineResource({
  uri: 'myna://limits',
  name: 'limits',
  title: 'Limits',
  description:
    'Length and count caps of messages and templates, media types with their size caps, and the Graph API version.',
  listed: () => true,
  read: pending,
});

/** Every resource, in `RESOURCE_URIS` order. */
export const resources: ReadonlyArray<ResourceDefinition> = [
  phoneNumberResource,
  businessProfileResource,
  templatesResource,
  errorsResource,
  limitsResource,
];
