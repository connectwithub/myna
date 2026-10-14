import {
  BusinessScopedUserIdSchema,
  LIMITS,
  PricingSchema,
  RecipientSchema,
  type TemplateButtonInput,
  type TemplateHeaderInput,
  type TemplateMessage,
  WebhookErrorSchema,
} from '@mynakit/cloud-api';
import { z } from 'zod';
import { ID_PATTERN, RECIPIENT_KEY_PATTERN, RESERVED_CAMPAIGN_IDS } from './ids.js';

/** A campaign id: letters, digits, `_` and `-`, at most 64 characters, not a reserved word. */
export const CampaignIdSchema = z
  .string()
  .regex(ID_PATTERN, 'expected 1 to 64 letters, digits, "_" or "-"')
  .refine((id) => !RESERVED_CAMPAIGN_IDS.has(id), 'this id is reserved');

/** A tenant or phone-number id: letters, digits, `_` and `-`, at most 64 characters. */
export const IdSchema = z
  .string()
  .regex(ID_PATTERN, 'expected 1 to 64 letters, digits, "_" or "-"');

/** A recipient key: letters, digits and `._@+=-`, at most 135 characters. */
export const RecipientKeySchema = z
  .string()
  .regex(RECIPIENT_KEY_PATTERN, 'expected 1 to 135 letters, digits or "._@+=-"');

/**
 * Exactly one of `to` and `recipient`, as cloud-api's send helpers take them.
 * Meta takes both and sends to `to`, so a row naming both would not go where it
 * seems to, and one naming neither goes nowhere. Either way both fields get an
 * issue that says why, in cloud-api's words.
 */
export function checkSendTarget(
  value: { to?: string | undefined; recipient?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  const hasTo = value.to !== undefined;
  const hasRecipient = value.recipient !== undefined;
  if (hasTo !== hasRecipient) return;
  const reason = hasTo
    ? 'expected to or recipient, not both: Meta would send to to and ignore recipient'
    : 'expected a phone number in to or a business-scoped user id in recipient';
  ctx.addIssue({ code: 'custom', message: reason, path: ['to'] });
  ctx.addIssue({ code: 'custom', message: reason, path: ['recipient'] });
}

type TemplateComponents = NonNullable<TemplateMessage['template']['components']>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A template header value. Its fields are checked by cloud-api when the message is sent. */
const HeaderSchema = z.custom<TemplateHeaderInput>(
  (value) => isRecord(value) && typeof value.type === 'string',
  'expected a header value with a type',
);

/** Template body values: a list for positional variables, an object for named ones. */
const BodySchema = z.union([z.array(z.string()), z.record(z.string(), z.string())]);

/** Button values. Their fields are checked by cloud-api when the message is sent. */
const ButtonsSchema = z.array(
  z.custom<TemplateButtonInput>(
    (value) => isRecord(value) && typeof value.type === 'string' && Number.isInteger(value.index),
    'expected a button value with a type and an index',
  ),
);

/** Meta's `components` array, sent as given. */
const ComponentsSchema = z.custom<TemplateComponents>(
  (value) => Array.isArray(value) && value.every(isRecord),
  'expected an array of template components',
);

/** Fields every campaign template has. */
const templateName = {
  /** Name of an approved template. */
  name: z.string().min(1).max(LIMITS.templateName),
  /** Language and locale code of an approved translation, e.g. `en_US`. */
  language: z.string().min(1).max(32),
};

/** The template of a campaign, with values that recipients may replace field by field. */
const TemplateWithValuesSchema = z.strictObject({
  ...templateName,
  /** Value of the header variable, when the header has one. */
  header: HeaderSchema.optional(),
  /** Values of the body variables: a list in order, or an object keyed by name. */
  body: BodySchema.optional(),
  /** Values for the buttons that take one. */
  buttons: ButtonsSchema.optional(),
  /** Not allowed together with `header`, `body` or `buttons`. */
  components: z.undefined().optional(),
});

/** The template of a campaign, with Meta's `components` array sent as given to everyone. */
const TemplateWithComponentsSchema = z.strictObject({
  ...templateName,
  /** Meta's `components` array, sent as given. */
  components: ComponentsSchema,
  /** Not allowed together with `components`. */
  header: z.undefined().optional(),
  /** Not allowed together with `components`. */
  body: z.undefined().optional(),
  /** Not allowed together with `components`. */
  buttons: z.undefined().optional(),
});

/** The template a campaign sends: values to fill in, or Meta's `components` array. */
export const CampaignTemplateSchema = z.union([
  TemplateWithValuesSchema,
  TemplateWithComponentsSchema,
]);

/** A start time: a `Date` or epoch milliseconds, stored as epoch milliseconds. */
const StartAtSchema = z
  .union([z.date(), z.number()])
  .transform((value) => (value instanceof Date ? value.getTime() : value))
  .refine((ms) => Number.isSafeInteger(ms) && ms >= 0, 'expected a valid date');

/**
 * What {@link CampaignRunner.create} takes. Unknown fields are refused, so a
 * misspelt `startAt` cannot start a campaign at once by accident.
 */
export const CampaignInputSchema = z.strictObject({
  /** The campaign id, chosen by the application: 1 to 64 letters, digits, `_` or `-`. */
  id: CampaignIdSchema,
  /** The phone-number id to send from. The client options for it must name the same id. */
  phoneNumberId: IdSchema,
  /** The tenant the campaign belongs to, for per-tenant rate limits and hooks. */
  tenantId: IdSchema.optional(),
  /** The approved template to send. */
  template: CampaignTemplateSchema,
  /** A JSON reference to the audience, handed to the runner's `audience` resolver. */
  audience: z.json(),
  /** When to start. Omitted or in the past: at once. */
  startAt: StartAtSchema.optional(),
  /** Anything the application wants stored with the campaign, as JSON. */
  metadata: z.record(z.string(), z.json()).optional(),
});

/**
 * One recipient of a campaign, as an {@link Audience} yields it: a phone number
 * in `to` or a business-scoped user id in `recipient`, exactly one. Unknown
 * fields are dropped. A recipient that fails this schema is recorded `skipped`
 * (`invalid_recipient`) and the run goes on.
 *
 * The exactly-one check is a refinement, so `.pick()` and `.omit()` throw on
 * this schema; `.shape` and `.extend()` with new fields work.
 */
export const CampaignRecipientSchema = z
  .object({
    /** Phone number in international format: digits, optionally after a `+`. Not with `recipient`. */
    to: RecipientSchema.optional(),
    /**
     * Business-scoped user id or parent BSUID, whole, as a webhook gave it. Not
     * with `to`. Meta refuses one-tap, zero-tap and copy-code authentication
     * templates sent this way (131062).
     */
    recipient: BusinessScopedUserIdSchema.optional(),
    /**
     * A stable key for the recipient. Default: the digits of `to`, or `recipient`
     * whole. A contact id keeps phone numbers and user ids out of the store.
     */
    key: RecipientKeySchema.optional(),
    /** Replaces the campaign's header value for this recipient. */
    header: HeaderSchema.optional(),
    /** Replaces the campaign's body values for this recipient. */
    body: BodySchema.optional(),
    /** Replaces the campaign's button values for this recipient. */
    buttons: ButtonsSchema.optional(),
  })
  .superRefine(checkSendTarget);

/**
 * A message status for {@link CampaignRunner.applyStatus}, taken from a status
 * webhook. Names are camelCase except `errors` and `pricing`, which pass
 * through in Meta's wire format.
 */
export const StatusUpdateSchema = z.object({
  /** The message id (`wamid.…`): the status's `id`. */
  messageId: z.string().min(1),
  /** The status: `sent`, `delivered`, `read`, `failed` or `deleted`. Any other value is ignored. */
  status: z.string().min(1),
  /** When the status changed, in Unix seconds, as Meta sends it (a string) or as a number. */
  timestamp: z.union([z.string(), z.number()]),
  /** The status's `biz_opaque_callback_data`, passed through as received. */
  callbackData: z.string().optional(),
  /** The status's `errors`, on a `failed` status. */
  errors: z.array(WebhookErrorSchema).optional(),
  /** The status's `pricing`, passed on to the `settle` hook. */
  pricing: PricingSchema.optional(),
});
