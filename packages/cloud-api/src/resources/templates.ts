// biome-ignore-all lint/correctness/noUnusedPrivateClassMembers: the endpoints that read these fields are not implemented yet
import type { GraphTransport } from '../transport/transport.js';

/**
 * Message templates of one WhatsApp Business Account: list, read, create, edit
 * and delete. Needs the client's `businessAccountId`.
 */
export class TemplatesApi {
  readonly #transport: GraphTransport;
  readonly #businessAccountId: string | undefined;

  constructor(transport: GraphTransport, businessAccountId: string | undefined) {
    this.#transport = transport;
    this.#businessAccountId = businessAccountId;
  }
}
