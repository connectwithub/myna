import { describe, expect, it } from 'vitest';
import {
  AuthError,
  CloudApiClient,
  type CloudApiClientOptions,
  type MetaApiError,
  PermanentError,
  RecipientError,
} from '../src/index.js';
import type { SentMessage } from '../src/resources/messages.js';
import { writeFixture } from './support/fixtures.js';
import { readLiveEnv } from './support/live-env.js';

// Runs only with `pnpm test:live` and the variables listed in ./support/live-env.ts.
// The template case sends MYNA_LIVE_TEMPLATE_NAME in MYNA_LIVE_TEMPLATE_LANGUAGE,
// by default the `hello_world` sample (`en_US`) every test number starts with.
// With MYNA_RECORD=1 each accepted send is scrubbed and written to
// test/fixtures/messages/, and each error response to test/fixtures/errors/.
// The send to MYNA_LIVE_TO_USER_ID is checked but not recorded.
const live = readLiveEnv();

const recordedOn = () => new Date().toISOString().slice(0, 10);

describe.skipIf(!live.enabled)('live: send messages', () => {
  const client = (overrides: Partial<CloudApiClientOptions> = {}) =>
    new CloudApiClient({
      accessToken: live.accessToken,
      phoneNumberId: live.phoneNumberId,
      ...overrides,
    });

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
          recordedOn: recordedOn(),
        },
        status: 200,
        body: sent.response,
      },
      live,
    );
  }

  /**
   * Send a text with a client that records the raw error answer, expect it to
   * fail with `errorClass`, and write the answer as an error fixture when
   * recording is on.
   */
  async function expectRecordedError(
    file: string,
    errorClass: typeof MetaApiError,
    options: { to: string; overrides?: Partial<CloudApiClientOptions> },
  ): Promise<MetaApiError> {
    let answer: { status: number; body: unknown } | undefined;
    const recordingFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (!response.ok) answer = { status: response.status, body: await response.clone().json() };
      return response;
    };
    const wa = client({ ...options.overrides, fetch: recordingFetch, retry: false });

    const error = await wa.messages
      .sendText({ to: options.to, body: `Myna live check ${new Date().toISOString()}` })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(errorClass);
    if (!answer) throw new Error('Meta answered without an error response');

    writeFixture(
      `errors/${file}`,
      {
        meta: {
          method: 'POST',
          endpoint: '/{phone-number-id}/messages',
          graphVersion: wa.transport.apiVersion,
          schema: 'MetaErrorResponseSchema',
          recordedOn: recordedOn(),
          errorClass: errorClass.name,
        },
        ...answer,
      },
      live,
    );
    return error as MetaApiError;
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
      name: live.templateName,
      language: live.templateLanguage,
    });
    expect(sent.id).toMatch(/^wamid\./);
    record('send-template.json', wa, sent);
  });

  // Set MYNA_LIVE_TO_USER_ID to the business-scoped user id of the MYNA_LIVE_TO
  // recipient, as a webhook from that user carries it. A send to the phone number
  // keeps the number in later webhooks, so this one is opt-in.
  it.skipIf(live.toUserId === undefined)(
    'Meta accepts a text message to a business-scoped user id',
    async () => {
      const sent = await client().messages.sendText({
        recipient: live.toUserId ?? '',
        body: `Myna live check ${new Date().toISOString()}`,
      });
      expect(sent.id).toMatch(/^wamid\./);
      // Meta answers with the user id and no phone number.
      expect(sent.userId).toBe(live.toUserId);
      expect(sent.waId).toBeUndefined();
    },
  );

  it('Meta refuses a token it cannot parse with 190', async () => {
    const error = await expectRecordedError('bad-token.json', AuthError, {
      to: live.to,
      overrides: { accessToken: 'myna-live-check-not-a-token' },
    });
    expect(error.code).toBe(190);
  });

  it('Meta answers a phone-number id it does not know with 100/33', async () => {
    const error = await expectRecordedError('wrong-phone-number-id.json', PermanentError, {
      to: live.to,
      overrides: { phoneNumberId: '1' },
    });
    expect(error.code).toBe(100);
    expect(error.subcode).toBe(33);
  });

  // Set MYNA_LIVE_UNLISTED_TO only for a Meta test number, which has an allowed
  // list. A production number would deliver the message.
  it.skipIf(live.unlistedTo === undefined)(
    'Meta refuses a recipient outside the allowed list with 131030',
    async () => {
      const error = await expectRecordedError('not-in-allowed-list.json', RecipientError, {
        to: live.unlistedTo ?? '',
      });
      expect(error.code).toBe(131030);
    },
  );
});
