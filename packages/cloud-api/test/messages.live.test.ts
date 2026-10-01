import { describe, expect, it } from 'vitest';
import { CloudApiClient } from '../src/index.js';
import type { SentMessage } from '../src/resources/messages.js';
import { writeFixture } from './support/fixtures.js';
import { readLiveEnv } from './support/live-env.js';

// Runs only with `pnpm test:live` and the variables listed in ./support/live-env.ts.
// The template case sends MYNA_LIVE_TEMPLATE_NAME in MYNA_LIVE_TEMPLATE_LANGUAGE,
// by default the `hello_world` sample (`en_US`) every test number starts with.
// With MYNA_RECORD=1 each accepted send is scrubbed and written to test/fixtures/messages/.
const live = readLiveEnv();
const template = {
  name: process.env.MYNA_LIVE_TEMPLATE_NAME || 'hello_world',
  language: process.env.MYNA_LIVE_TEMPLATE_LANGUAGE || 'en_US',
};

describe.skipIf(!live.enabled)('live: send messages', () => {
  const client = () =>
    new CloudApiClient({ accessToken: live.accessToken, phoneNumberId: live.phoneNumberId });

  /** Write the send response as a fixture, when recording is on. */
  function record(file: string, wa: CloudApiClient, sent: SentMessage): void {
    writeFixture(
      `messages/${file}`,
      {
        meta: {
          method: 'POST',
          endpoint: '/{phone-number-id}/messages',
          graphVersion: wa.transport.apiVersion,
          schema: 'SendMessageResponseSchema',
          recordedOn: new Date().toISOString().slice(0, 10),
        },
        status: 200,
        body: sent.response,
      },
      live,
    );
  }

  it('Meta accepts a text message', async () => {
    const wa = client();
    const sent = await wa.messages.sendText({
      to: live.to,
      body: `Myna live check ${new Date().toISOString()}`,
    });
    // Acceptance only. Delivery (or a 131047 window failure) arrives later by webhook.
    expect(sent.id).toMatch(/^wamid\./);
    record('send-text.json', wa, sent);
  });

  it('Meta accepts the sample template', async () => {
    const wa = client();
    const sent = await wa.messages.sendTemplate({
      to: live.to,
      name: template.name,
      language: template.language,
    });
    expect(sent.id).toMatch(/^wamid\./);
    record('send-template.json', wa, sent);
  });
});
