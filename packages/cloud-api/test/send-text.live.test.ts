import { describe, expect, it } from 'vitest';
import { CloudApiClient } from '../src/index.js';

// Runs only with `pnpm test:live` and these variables set (never commit them):
//   MYNA_LIVE_ACCESS_TOKEN     token for your own Meta test app
//   MYNA_LIVE_PHONE_NUMBER_ID  your test number's phone-number id
//   MYNA_LIVE_TO               a recipient on the test number's allowed list who
//                              has messaged the test number in the last 24 hours
const env = {
  accessToken: process.env.MYNA_LIVE_ACCESS_TOKEN,
  phoneNumberId: process.env.MYNA_LIVE_PHONE_NUMBER_ID,
  to: process.env.MYNA_LIVE_TO,
};
const ready =
  process.env.MYNA_LIVE === '1' && Boolean(env.accessToken && env.phoneNumberId && env.to);

describe.skipIf(!ready)('live: send text', () => {
  it('Meta accepts a text message', async () => {
    const wa = new CloudApiClient({
      accessToken: env.accessToken as string,
      phoneNumberId: env.phoneNumberId as string,
    });
    const sent = await wa.messages.sendText({
      to: env.to as string,
      body: `Myna live check ${new Date().toISOString()}`,
    });
    // Acceptance only. Delivery (or a 131047 window failure) arrives later by webhook.
    expect(sent.id).toMatch(/^wamid\./);
  });
});
