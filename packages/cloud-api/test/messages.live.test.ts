import { describe, expect, it } from 'vitest';
import { CloudApiClient } from '../src/index.js';
import { readLiveEnv } from './support/live-env.js';

// Runs only with `pnpm test:live` and the variables listed in ./support/live-env.ts.
const live = readLiveEnv();

describe.skipIf(!live.enabled)('live: send text', () => {
  it('Meta accepts a text message', async () => {
    const wa = new CloudApiClient({
      accessToken: live.accessToken,
      phoneNumberId: live.phoneNumberId,
    });
    const sent = await wa.messages.sendText({
      to: live.to,
      body: `Myna live check ${new Date().toISOString()}`,
    });
    // Acceptance only. Delivery (or a 131047 window failure) arrives later by webhook.
    expect(sent.id).toMatch(/^wamid\./);
  });
});
