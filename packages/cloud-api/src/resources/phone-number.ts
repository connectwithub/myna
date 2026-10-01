// biome-ignore-all lint/correctness/noUnusedPrivateClassMembers: the endpoints that read these fields are not implemented yet
import type { GraphTransport } from '../transport/transport.js';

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
}
