import {
  type BusinessProfile,
  type ErrorCategory,
  LIMITS,
  MEDIA_TYPES,
  META_ERROR_CODES,
  type MessageTemplate,
  type PhoneNumberInfo,
} from '@mynakit/cloud-api';
import type { MynaContext } from '../context.js';
import { MYNA_MCP_DEFAULTS } from '../defaults.js';
import { CATEGORY_GUIDANCE, ERROR_NOTES, findErrorNote } from '../knowledge/error-notes.js';
import { defineResource, type ResourceContext, type ResourceDefinition } from '../registry.js';

/** What `myna://limits` holds: cloud-api's caps and the Graph API version in use. */
export interface LimitsContent {
  /** Length and count caps of messages, templates and the business profile. */
  readonly limits: typeof LIMITS;
  /** The media types Meta accepts, with their MIME types and size caps in bytes. */
  readonly mediaTypes: typeof MEDIA_TYPES;
  /** The Graph API version the server calls, e.g. `v25.0`. */
  readonly graphApiVersion: string;
}

/** One error category in `myna://errors`. */
export interface ErrorCategoryEntry {
  /** The category, as `classifyMetaError` names it. */
  readonly category: ErrorCategory;
  /** Whether errors of the category are worth retrying later, as a rule. */
  readonly retryable: boolean;
  /** What the category means. */
  readonly meaning: string;
  /** What to do about an error in it. */
  readonly whatToDo: string;
}

/** A note for one subcode of a code in `myna://errors`, e.g. 33 under 100. */
export interface ErrorSubcodeEntry {
  /** Meta's `error_subcode`. */
  readonly subcode: number;
  /** A short name for the error. */
  readonly title: string;
  /** What to check next. */
  readonly hint: string;
}

/** One code of Myna's table in `myna://errors`. */
export interface ErrorCodeEntry {
  /** Meta's error code. */
  readonly code: number;
  /** The category `classifyMetaError` puts it in. */
  readonly category: ErrorCategory;
  /** Whether a call that failed with it could succeed later. */
  readonly retryable: boolean;
  /** A short name for the error, when Myna has a note on it. */
  readonly title?: string;
  /** What to check next, when Myna has a note on it. */
  readonly hint?: string;
  /** Notes for particular subcodes of this code, when Myna has any. */
  readonly subcodes?: ReadonlyArray<ErrorSubcodeEntry>;
}

/** What `myna://errors` holds. */
export interface ErrorsContent {
  /** The six categories, in the order cloud-api documents them. */
  readonly categories: ReadonlyArray<ErrorCategoryEntry>;
  /** Every code Myna's table classifies, in ascending order, with its note. */
  readonly codes: ReadonlyArray<ErrorCodeEntry>;
}

/** What `myna://templates` holds. */
export interface TemplatesContent {
  /** The templates, each with its components, in the order Meta lists them. */
  readonly templates: ReadonlyArray<MessageTemplate>;
  /** True when the business account has more templates than the resource holds. */
  readonly truncated: boolean;
}

/** The content of `myna://limits` for a server. Shared with the `draft_template` prompt. */
export function limitsContent(ctx: Pick<MynaContext, 'settings'>): LimitsContent {
  return { limits: LIMITS, mediaTypes: MEDIA_TYPES, graphApiVersion: ctx.settings.graphApiVersion };
}

/** The content of `myna://errors`: the category guidance and the code table joined with the notes. */
export function errorsContent(): ErrorsContent {
  return {
    categories: Object.values(CATEGORY_GUIDANCE).map(
      ({ category, retryable, meaning, whatToDo }) => ({ category, retryable, meaning, whatToDo }),
    ),
    codes: META_ERROR_CODES.map(({ code, category, retryable }) => {
      const note = findErrorNote(code);
      const subcodes = subcodeNotes(code);
      return {
        code,
        category,
        retryable,
        ...(note === undefined ? {} : { title: note.title, hint: note.hint }),
        ...(subcodes.length === 0 ? {} : { subcodes }),
      };
    }),
  };
}

function subcodeNotes(code: number): ErrorSubcodeEntry[] {
  const prefix = `${code}/`;
  return [...ERROR_NOTES.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, note]) => ({
      subcode: Number(key.slice(prefix.length)),
      title: note.title,
      hint: note.hint,
    }))
    .sort((a, b) => a.subcode - b.subcode);
}

/**
 * Every template of the business account with its components, following
 * Meta's pages until `maxItems` are read. One more template than that sets
 * `truncated`, and no further page is fetched.
 */
export async function readTemplates(
  ctx: ResourceContext,
  maxItems: number = MYNA_MCP_DEFAULTS.templatesResourceMaxItems,
): Promise<TemplatesContent> {
  const templates: MessageTemplate[] = [];
  let truncated = false;
  for await (const template of ctx.client.templates.list()) {
    ctx.signal.throwIfAborted();
    if (templates.length >= maxItems) {
      truncated = true;
      break;
    }
    templates.push(template);
  }
  return { templates, truncated };
}

/** `myna://phone-number`: the phone number's record. */
export const phoneNumberResource = defineResource({
  uri: 'myna://phone-number',
  name: 'phone-number',
  title: 'Phone number',
  description:
    'The phone number this server sends from, as Meta reports it: display number, verified name, quality rating, throughput and messaging limit.',
  listed: () => true,
  read: (ctx): Promise<PhoneNumberInfo> => ctx.client.phoneNumber.get(),
});

/** `myna://business-profile`: the number's business profile. */
export const businessProfileResource = defineResource({
  uri: 'myna://business-profile',
  name: 'business-profile',
  title: 'Business profile',
  description:
    'The business profile of this number: about text, address, description, email, vertical and websites.',
  listed: () => true,
  read: (ctx): Promise<BusinessProfile> => ctx.client.businessProfile.get(),
});

/** `myna://templates`: every template with its components; listed only with a business account id. */
export const templatesResource = defineResource({
  uri: 'myna://templates',
  name: 'templates',
  title: 'Message templates',
  description: `Every message template of the business account, with its components, as { templates, truncated }: at most ${MYNA_MCP_DEFAULTS.templatesResourceMaxItems}, and truncated is true when there are more. Needs WHATSAPP_BUSINESS_ACCOUNT_ID.`,
  listed: (ctx) => ctx.client.businessAccountId !== undefined,
  read: (ctx) => readTemplates(ctx),
});

/** `myna://errors`: the error categories and every code Myna's table knows, with notes. */
export const errorsResource = defineResource({
  uri: 'myna://errors',
  name: 'errors',
  title: 'Meta error codes',
  description:
    'The six error categories with what they mean and what to do, and every Meta error code Myna classifies, with its category, whether it is retryable, and a note on what to check next.',
  listed: () => true,
  read: async () => errorsContent(),
});

/** `myna://limits`: the length, count and media caps. */
export const limitsResource = defineResource({
  uri: 'myna://limits',
  name: 'limits',
  title: 'Limits',
  description:
    'Length and count caps of messages, templates and the business profile, the media types Meta accepts with their size caps in bytes, and the Graph API version in use.',
  listed: () => true,
  read: async (ctx) => limitsContent(ctx),
});

/** Every resource, in `RESOURCE_URIS` order. */
export const resources: ReadonlyArray<ResourceDefinition> = [
  phoneNumberResource,
  businessProfileResource,
  templatesResource,
  errorsResource,
  limitsResource,
];
