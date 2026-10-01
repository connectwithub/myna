import { MynaError } from './errors/errors.js';
import { MessagesApi } from './resources/messages.js';
import { GraphTransport, type TransportOptions } from './transport/transport.js';

export interface CloudApiClientOptions extends TransportOptions {
  /**
   * The id of the sending phone number (from WhatsApp Manager or the
   * phone-numbers API). Not the phone number itself and not the business
   * account id — those are different ids and Meta answers with error 100/33.
   */
  phoneNumberId: string;
}

/**
 * Client for one WhatsApp Business phone number on the Cloud API.
 *
 * ```ts
 * const wa = new CloudApiClient({ accessToken, phoneNumberId });
 * const sent = await wa.messages.sendText({ to: '15551234567', body: 'Hello' });
 * ```
 */
export class CloudApiClient {
  readonly phoneNumberId: string;
  readonly messages: MessagesApi;
  /** The underlying transport, for Graph calls Myna does not wrap yet. */
  readonly transport: GraphTransport;

  constructor(options: CloudApiClientOptions) {
    if (!options.phoneNumberId) {
      throw new MynaError('phoneNumberId is required', { retryable: false });
    }
    this.phoneNumberId = options.phoneNumberId;
    this.transport = new GraphTransport(options);
    this.messages = new MessagesApi(this.transport, options.phoneNumberId);
  }
}
