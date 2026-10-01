import { UnexpectedResponseError } from '../errors/errors.js';
import { SuccessResponseSchema } from '../schemas/common.js';
import {
  type BusinessProfile,
  BusinessProfileResponseSchema,
  DEFAULT_BUSINESS_PROFILE_FIELDS,
  DEFAULT_PHONE_NUMBER_FIELDS,
  FieldListSchema,
  type PhoneNumberInfo,
  PhoneNumberInfoSchema,
  type UpdateBusinessProfileInput,
  UpdateBusinessProfileInputSchema,
} from '../schemas/phone-number.js';
import type { GraphTransport } from '../transport/transport.js';
import { parseOrThrow } from './shared.js';

/**
 * The sending phone number as Meta reports it: display number, verified name,
 * quality rating, throughput and messaging limit.
 */
export class PhoneNumberApi {
  readonly #transport: GraphTransport;
  readonly #phoneNumberId: string;

  constructor(transport: GraphTransport, phoneNumberId: string) {
    this.#transport = transport;
    this.#phoneNumberId = phoneNumberId;
  }

  /**
   * Read the phone number's details: `GET /{phone-number-id}`.
   *
   * By default this asks for the display phone number, verified name, quality
   * rating, throughput and messaging limit (`whatsapp_business_manager_messaging_limit`).
   * Pass `fields` to ask for others, such as `status` or `code_verification_status`.
   * Meta fails the whole read when one name is not a field of the configured
   * Graph version, so spell them as its reference does.
   *
   * Reading is safe to repeat, so a transient failure is retried.
   */
  async get(
    options: { fields?: ReadonlyArray<string> | undefined } = {},
  ): Promise<PhoneNumberInfo> {
    const fields = requestedFields(options.fields, DEFAULT_PHONE_NUMBER_FIELDS);
    return this.#transport.request({
      method: 'GET',
      path: `/${encodeURIComponent(this.#phoneNumberId)}`,
      query: { fields: fields.join(',') },
      schema: PhoneNumberInfoSchema,
      idempotent: true,
    });
  }
}

/**
 * The phone number's business profile (about text, address, description, email,
 * vertical and websites): read it and update its text fields.
 */
export class BusinessProfileApi {
  readonly #transport: GraphTransport;
  readonly #phoneNumberId: string;

  constructor(transport: GraphTransport, phoneNumberId: string) {
    this.#transport = transport;
    this.#phoneNumberId = phoneNumberId;
  }

  /**
   * Read the business profile: `GET /{phone-number-id}/whatsapp_business_profile`.
   *
   * By default this asks for every profile field Meta documents, including the
   * profile picture URL. Pass `fields` to ask for fewer. Meta lists the profile
   * as a one-entry `data` array; this returns the entry.
   *
   * Reading is safe to repeat, so a transient failure is retried.
   */
  async get(
    options: { fields?: ReadonlyArray<string> | undefined } = {},
  ): Promise<BusinessProfile> {
    const fields = requestedFields(options.fields, DEFAULT_BUSINESS_PROFILE_FIELDS);
    const response = await this.#transport.request({
      method: 'GET',
      path: this.#path(),
      query: { fields: fields.join(',') },
      schema: BusinessProfileResponseSchema,
      idempotent: true,
    });
    const profile = response.data[0];
    if (!profile) {
      // Unreachable: the schema requires one entry. Kept so the types stay honest.
      throw new UnexpectedResponseError('Business profile response had no profile', {
        httpStatus: 200,
        responseBody: response,
      });
    }
    return profile;
  }

  /**
   * Update the business profile: `POST /{phone-number-id}/whatsapp_business_profile`.
   *
   * Sends `messaging_product: 'whatsapp'` and only the fields given; a field
   * left out keeps its value. Each field is checked against Meta's limits first,
   * and nothing is sent when one is over: `about` 1 to 139 characters, `address`
   * 256, `description` 512, `email` 128 in valid email format, at most two
   * `websites` of 256 characters, and `vertical` one of the values Meta lists
   * (or an empty string). The profile picture is not updated here.
   *
   * Repeating the same update leaves the same profile, so a transient failure is retried.
   *
   * @throws {ValidationError} when no field is given or a field breaks a limit.
   */
  async update(input: UpdateBusinessProfileInput): Promise<void> {
    const fields = parseOrThrow(
      UpdateBusinessProfileInputSchema,
      input,
      'Invalid business profile update',
    );
    const response = await this.#transport.request({
      method: 'POST',
      path: this.#path(),
      body: {
        ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
        messaging_product: 'whatsapp',
      },
      schema: SuccessResponseSchema,
      idempotent: true,
    });
    if (!response.success) {
      throw new UnexpectedResponseError('Meta did not apply the business profile update', {
        httpStatus: 200,
        responseBody: response,
      });
    }
  }

  #path(): string {
    return `/${encodeURIComponent(this.#phoneNumberId)}/whatsapp_business_profile`;
  }
}

/** The caller's field list checked before the network, or the default list. */
function requestedFields(
  fields: ReadonlyArray<string> | undefined,
  defaults: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return fields === undefined ? defaults : parseOrThrow(FieldListSchema, fields, 'Invalid fields');
}
