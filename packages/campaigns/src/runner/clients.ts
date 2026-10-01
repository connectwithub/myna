import { CloudApiClient, type CloudApiClientOptions, MynaError } from '@mynakit/cloud-api';
import type { Campaign, CampaignRunnerOptions, ClientRef } from '../types.js';

/**
 * One `CloudApiClient` per phone number, built from the runner's `client`
 * option with transport retries off: the runner retries by itself, by the
 * error, and a transport retry would hold the token and the worker slot and
 * hide a 130429. The client options must name the campaign's phone number.
 */
export class ClientCache {
  readonly #source: CampaignRunnerOptions['client'];
  readonly #clients = new Map<string, Promise<CloudApiClient>>();

  constructor(source: CampaignRunnerOptions['client']) {
    this.#source = source;
  }

  /**
   * The client for a campaign's phone number, built on first use.
   *
   * @throws {MynaError} when the client options name another phone-number id.
   */
  forCampaign(
    campaign: Pick<Campaign, 'id' | 'phoneNumberId' | 'tenantId'>,
  ): Promise<CloudApiClient> {
    const cached = this.#clients.get(campaign.phoneNumberId);
    if (cached) return cached;
    const built = this.#build(campaign);
    this.#clients.set(campaign.phoneNumberId, built);
    built.catch(() => {
      if (this.#clients.get(campaign.phoneNumberId) === built) {
        this.#clients.delete(campaign.phoneNumberId);
      }
    });
    return built;
  }

  async #build(
    campaign: Pick<Campaign, 'id' | 'phoneNumberId' | 'tenantId'>,
  ): Promise<CloudApiClient> {
    const ref: ClientRef = {
      campaignId: campaign.id,
      phoneNumberId: campaign.phoneNumberId,
      ...(campaign.tenantId === undefined ? {} : { tenantId: campaign.tenantId }),
    };
    const source = this.#source;
    const options: CloudApiClientOptions | undefined =
      typeof source === 'function' ? await source(ref) : source;
    if (options?.phoneNumberId !== campaign.phoneNumberId) {
      throw new MynaError(
        `The client options for campaign ${campaign.id} name phone-number id ${String(options?.phoneNumberId)}, not ${campaign.phoneNumberId}`,
        { retryable: false },
      );
    }
    return new CloudApiClient({ ...options, retry: false });
  }
}
