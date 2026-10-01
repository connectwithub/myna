import { MynaError } from '@mynakit/cloud-api';
import type { RunStatus } from './types.js';

/**
 * A campaign operation that conflicts with the campaign's current state: a
 * second `create` with the same id, a `start` of a running campaign, a `resume`
 * of a cancelled one, a `purge` of one that has not finished, or a race lost to
 * another caller. Nothing was changed.
 */
export class CampaignConflictError extends MynaError {
  /** The campaign id. */
  readonly campaignId: string;
  /** The run status found when the operation was refused. */
  readonly status: RunStatus;
  /** The operation that was refused. */
  readonly operation: 'create' | 'start' | 'pause' | 'resume' | 'cancel' | 'purge';

  constructor(
    campaignId: string,
    status: RunStatus,
    operation: CampaignConflictError['operation'],
  ) {
    super(
      operation === 'create'
        ? `Campaign ${campaignId} already exists (${status})`
        : `Cannot ${operation} campaign ${campaignId}: it is ${status}`,
      { retryable: false },
    );
    this.campaignId = campaignId;
    this.status = status;
    this.operation = operation;
  }
}

/** No campaign with this id: it was never created, or it was purged or expired. */
export class CampaignNotFoundError extends MynaError {
  /** The campaign id. */
  readonly campaignId: string;

  constructor(campaignId: string) {
    super(`Campaign ${campaignId} not found`, { retryable: false });
    this.campaignId = campaignId;
  }
}
