import { MynaError } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { CampaignConflictError, CampaignNotFoundError } from '../src/index.js';

describe('campaign errors', () => {
  it('a conflict carries the campaign, the status found and the operation refused', () => {
    const error = new CampaignConflictError('c1', 'cancelled', 'resume');
    expect(error).toBeInstanceOf(MynaError);
    expect(error).toMatchObject({
      name: 'CampaignConflictError',
      campaignId: 'c1',
      status: 'cancelled',
      operation: 'resume',
      retryable: false,
      message: 'Cannot resume campaign c1: it is cancelled',
    });
    expect(new CampaignConflictError('c1', 'running', 'create').message).toBe(
      'Campaign c1 already exists (running)',
    );
  });

  it('a missing campaign names its id', () => {
    const error = new CampaignNotFoundError('c9');
    expect(error).toBeInstanceOf(MynaError);
    expect(error).toMatchObject({
      name: 'CampaignNotFoundError',
      campaignId: 'c9',
      retryable: false,
    });
    expect(error.message).toBe('Campaign c9 not found');
  });
});
