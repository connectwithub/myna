/**
 * Schemas for the sending phone number and its business profile. They follow
 * Meta's Graph API v25.0 references "WhatsApp Business Account Phone Number API"
 * and "WhatsApp Business Profile API", with the guides "Business phone numbers",
 * "Messaging Limits", "Throughput" and "Business profiles".
 */
import { z } from 'zod';
import { LIMITS } from './limits.js';

/**
 * Every field that Meta documents for `GET /{phone-number-id}` at v25.0, across
 * the phone number reference and the phone number, throughput and messaging
 * limits guides. `id` is always returned and never has to be requested.
 *
 * Meta fails a field-list read as a whole when one name is unknown to the
 * configured version, so Myna requests only names from this list by default.
 */
export const PHONE_NUMBER_FIELDS = [
  'id',
  'display_phone_number',
  'verified_name',
  'quality_rating',
  'code_verification_status',
  'name_status',
  'status',
  'throughput',
  'whatsapp_business_manager_messaging_limit',
] as const;

/**
 * Fields `PhoneNumberApi.get` requests when the caller names none: the display
 * number, verified name, quality rating, throughput and messaging limit.
 *
 * The messaging limit is `whatsapp_business_manager_messaging_limit`. Meta
 * deprecated `messaging_limit_tier`, which it used to return, in its favour.
 */
export const DEFAULT_PHONE_NUMBER_FIELDS = [
  'display_phone_number',
  'verified_name',
  'quality_rating',
  'throughput',
  'whatsapp_business_manager_messaging_limit',
] as const;

/**
 * Every field that Meta documents for `GET /{phone-number-id}/whatsapp_business_profile`
 * at v25.0. `messaging_product` comes back whether or not it is requested.
 */
export const BUSINESS_PROFILE_FIELDS = [
  'messaging_product',
  'about',
  'address',
  'description',
  'email',
  'profile_picture_url',
  'websites',
  'vertical',
] as const;

/** Fields `BusinessProfileApi.get` requests when the caller names none. */
export const DEFAULT_BUSINESS_PROFILE_FIELDS = [
  'about',
  'address',
  'description',
  'email',
  'profile_picture_url',
  'websites',
  'vertical',
] as const;

/**
 * The business categories Meta accepts in a profile's `vertical`. Meta accepts
 * an empty string as well.
 */
export const BUSINESS_VERTICALS = [
  'ALCOHOL',
  'APPAREL',
  'AUTO',
  'BEAUTY',
  'EDU',
  'ENTERTAIN',
  'EVENT_PLAN',
  'FINANCE',
  'GOVT',
  'GROCERY',
  'HEALTH',
  'HOTEL',
  'NONPROFIT',
  'ONLINE_GAMBLING',
  'OTC_DRUGS',
  'OTHER',
  'PHYSICAL_GAMBLING',
  'PROF_SERVICES',
  'RESTAURANT',
  'RETAIL',
  'TRAVEL',
] as const;

/** The `fields` a caller passes to a read: at least one name, none blank. */
export const FieldListSchema = z.array(z.string().trim().min(1)).min(1);

/**
 * A business phone number as `GET /{phone-number-id}` reports it. Meta returns
 * only the fields that were requested, so everything but `id` is optional;
 * unrequested and unknown fields are simply absent or passed through.
 */
export const PhoneNumberInfoSchema = z.looseObject({
  /** The phone-number id. Always returned. */
  id: z.string().min(1),
  /** The number as people see it, with spaces and a plus sign, e.g. `+1 555-000-0000`. */
  display_phone_number: z.string().optional(),
  /** The business name WhatsApp verified for the number. */
  verified_name: z.string().optional(),
  /** `GREEN`, `YELLOW` or `RED`; `NA` (or `UNKNOWN`) while no rating has been determined. */
  quality_rating: z.string().optional(),
  /** Two-step verification state: `VERIFIED`, `UNVERIFIED`, `NOT_VERIFIED` or `EXPIRED`. */
  code_verification_status: z.string().optional(),
  /** State of the display name review, e.g. `APPROVED`. In beta; not offered to every account. */
  name_status: z.string().optional(),
  /** Connection state, e.g. `CONNECTED`. A number must be connected to send. */
  status: z.string().optional(),
  /** The number's message throughput. */
  throughput: z
    .looseObject({
      /** Meta's name for the number's current throughput level. */
      level: z.string().optional(),
    })
    .optional(),
  /**
   * The number of people the business can message outside a customer service
   * window in 24 hours, as a tier such as `TIER_250`, `TIER_2K` or
   * `TIER_UNLIMITED`. Replaces the deprecated `messaging_limit_tier`.
   */
  whatsapp_business_manager_messaging_limit: z.string().optional(),
});

/**
 * A business phone number as Meta reports it.
 *
 * @useDeclaredType
 */
export type PhoneNumberInfo = z.output<typeof PhoneNumberInfoSchema>;

/**
 * A business profile as Meta reports it. Every field is optional because a
 * read returns only the fields that were requested and the profile may not
 * have set them all.
 */
export const BusinessProfileSchema = z.looseObject({
  /** `whatsapp`; Meta returns it whether or not it was asked for. */
  messaging_product: z.literal('whatsapp').optional(),
  /** The text of the profile's About section. */
  about: z.string().optional(),
  /** The business's address. */
  address: z.string().optional(),
  /** A description of the business. */
  description: z.string().optional(),
  /** The contact email address. */
  email: z.string().optional(),
  /** A URL for the profile picture. Changing the picture needs a resumable-upload handle. */
  profile_picture_url: z.string().optional(),
  /** Up to two website URLs. */
  websites: z.array(z.string()).optional(),
  /**
   * The business category. Reads are not limited to `BUSINESS_VERTICALS`,
   * since a profile may report a value an update cannot set.
   */
  vertical: z.string().optional(),
});

/**
 * A business profile as Meta reports it.
 *
 * @useDeclaredType
 */
export type BusinessProfile = z.output<typeof BusinessProfileSchema>;

/** Body of `GET /{phone-number-id}/whatsapp_business_profile`: the profile inside a `data` list. */
export const BusinessProfileResponseSchema = z.looseObject({
  data: z.array(BusinessProfileSchema).min(1),
});

export type BusinessProfileResponse = z.output<typeof BusinessProfileResponseSchema>;

/**
 * The profile fields an update may set, in Meta's names. Send only what
 * should change; a field left out keeps its value. Fields Myna does not model,
 * such as `profile_picture_handle`, pass through untouched.
 */
export const UpdateBusinessProfileInputSchema = z
  .looseObject({
    /** The About text, 1 to `LIMITS.profileAbout` characters. */
    about: z.string().min(1).max(LIMITS.profileAbout).optional(),
    /** The business's address, up to `LIMITS.profileAddress` characters. */
    address: z.string().max(LIMITS.profileAddress).optional(),
    /** A description of the business, up to `LIMITS.profileDescription` characters. */
    description: z.string().max(LIMITS.profileDescription).optional(),
    /** A contact email address in valid email format. */
    email: z.email().max(LIMITS.profileEmail).optional(),
    /** One of `BUSINESS_VERTICALS`, or an empty string. */
    vertical: z.union([z.enum(BUSINESS_VERTICALS), z.literal('')]).optional(),
    /** Up to `LIMITS.profileWebsites` `http:` or `https:` URLs. */
    websites: z
      .array(z.url({ protocol: /^https?$/ }).max(LIMITS.profileWebsite))
      .max(LIMITS.profileWebsites)
      .optional(),
  })
  .refine((fields) => Object.values(fields).some((value) => value !== undefined), {
    message: 'expected at least one field to update',
  });

/**
 * What `BusinessProfileApi.update` accepts.
 *
 * @useDeclaredType
 */
export type UpdateBusinessProfileInput = z.input<typeof UpdateBusinessProfileInputSchema>;
