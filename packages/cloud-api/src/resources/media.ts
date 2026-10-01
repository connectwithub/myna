// biome-ignore-all lint/correctness/noUnusedPrivateClassMembers: the endpoints that read these fields are not implemented yet
import type { GraphTransport } from '../transport/transport.js';

/**
 * Media for one phone number: upload a file to use in messages, read its
 * download URL and metadata, download its bytes, and delete it. A media id
 * belongs to the phone number that uploaded it.
 */
export class MediaApi {
  readonly #transport: GraphTransport;
  readonly #phoneNumberId: string;

  constructor(transport: GraphTransport, phoneNumberId: string) {
    this.#transport = transport;
    this.#phoneNumberId = phoneNumberId;
  }
}
