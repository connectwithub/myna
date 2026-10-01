import { MynaError } from './errors/errors.js';
import { MediaApi } from './resources/media.js';
import { MessagesApi } from './resources/messages.js';
import { BusinessProfileApi, PhoneNumberApi } from './resources/phone-number.js';
import { TemplatesApi } from './resources/templates.js';
import { GraphTransport, type TransportOptions } from './transport/transport.js';

/** Options for {@link CloudApiClient}: the phone number, and how to reach the Graph API. */
export interface CloudApiClientOptions extends TransportOptions {
  /**
   * The id of the sending phone number (from WhatsApp Manager or the
   * phone-numbers API). Not the phone number itself and not the business
   * account id — those are different ids and Meta answers with error 100/33.
   */
  phoneNumberId: string;
  /**
   * The WhatsApp Business Account id that owns the phone number. Needed only for
   * template management; sending does not use it.
   */
  businessAccountId?: string | undefined;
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
  /** The id of the phone number this client sends from. */
  readonly phoneNumberId: string;
  /** The business account id, when one was configured. */
  readonly businessAccountId: string | undefined;
  /** Send messages and mark received ones as read. */
  readonly messages: MessagesApi;
  /** Upload, read, download and delete media on this phone number. */
  readonly media: MediaApi;
  /** Template management on the business account. Needs `businessAccountId`. */
  readonly templates: TemplatesApi;
  /** The phone number's display number, verified name, quality rating and limits. */
  readonly phoneNumber: PhoneNumberApi;
  /** Read and update the phone number's business profile. */
  readonly businessProfile: BusinessProfileApi;
  /** The underlying transport, for Graph calls Myna does not wrap yet. */
  readonly transport: GraphTransport;

  /** @throws {MynaError} when `accessToken` or `phoneNumberId` is empty. */
  constructor(options: CloudApiClientOptions) {
    if (!options.phoneNumberId) {
      throw new MynaError('phoneNumberId is required', { retryable: false });
    }
    this.phoneNumberId = options.phoneNumberId;
    this.businessAccountId = options.businessAccountId;
    this.transport = new GraphTransport(options);
    this.messages = new MessagesApi(this.transport, options.phoneNumberId);
    this.media = new MediaApi(this.transport, options.phoneNumberId);
    this.templates = new TemplatesApi(this.transport, options.businessAccountId);
    this.phoneNumber = new PhoneNumberApi(this.transport, options.phoneNumberId);
    this.businessProfile = new BusinessProfileApi(this.transport, options.phoneNumberId);
  }
}
