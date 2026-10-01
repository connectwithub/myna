import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuthError,
  CloudApiClient,
  NetworkError,
  PermanentError,
  RateLimitError,
  RecipientError,
} from '../src/index.js';
import { type FakeGraphApi, startFakeGraphApi } from '../src/testing/index.js';

// End to end over real HTTP against the fake Graph API.
describe('send text end to end', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi({ allowedRecipients: ['+15550001111'] });
  });
  afterAll(() => graph.close());
  beforeEach(() => {
    graph.reset();
    wa = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: { baseDelayMs: 0, maxDelayMs: 5 },
    });
  });

  it('delivers a text message and returns the id Meta assigned', async () => {
    const sent = await wa.messages.sendText({ to: '+15550001111', body: 'Hello from Myna' });

    expect(sent.id).toMatch(/^wamid\./);
    expect(sent.waId).toBe('15550001111');
    expect(graph.accepted).toHaveLength(1);
    expect(graph.accepted[0]).toMatchObject({
      id: sent.id,
      payload: { type: 'text', text: { body: 'Hello from Myna' } },
    });
  });

  it('rejects a recipient outside the test-number allow list with 131030', async () => {
    const error = await wa.messages.sendText({ to: '15559998888', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(RecipientError);
    expect(error.code).toBe(131030);
    expect(error.details).toContain('allowed list');
    expect(error.fbtraceId).toBeTruthy();
  });

  it('maps a bad token to AuthError (190)', async () => {
    const bad = new CloudApiClient({
      accessToken: 'wrong',
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
    });
    const error = await bad.messages.sendText({ to: '15550001111', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(AuthError);
    expect(error.code).toBe(190);
    expect(graph.requests).toHaveLength(1);
  });

  it('maps a wrong phone-number id to 100/33', async () => {
    const wrongId = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: '999',
      baseUrl: graph.baseUrl,
    });
    const error = await wrongId.messages
      .sendText({ to: '15550001111', body: 'hi' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error).toMatchObject({ code: 100, subcode: 33 });
  });

  it('retries through a throughput limit and sends once', async () => {
    graph.failNext({ kind: 'meta-error', status: 400, code: 130429 });
    const sent = await wa.messages.sendText({ to: '15550001111', body: 'hi' });
    expect(sent.id).toMatch(/^wamid\./);
    expect(graph.requests).toHaveLength(2);
    expect(graph.accepted).toHaveLength(1);
  });

  it('surfaces a persistent rate limit as RateLimitError after the retry budget', async () => {
    for (let i = 0; i < 3; i++) graph.failNext({ kind: 'meta-error', status: 400, code: 131056 });
    await expect(wa.messages.sendText({ to: '15550001111', body: 'hi' })).rejects.toBeInstanceOf(
      RateLimitError,
    );
    expect(graph.requests).toHaveLength(3);
  });

  it('does not resend after a dropped connection', async () => {
    graph.failNext({ kind: 'drop-connection' });
    const error = await wa.messages.sendText({ to: '15550001111', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(graph.requests).toHaveLength(1);
  });

  it('does not resend after a gateway error page', async () => {
    graph.failNext({ kind: 'gateway-error', status: 504 });
    const error = await wa.messages.sendText({ to: '15550001111', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(error.retryable).toBe(false);
    expect(error.httpStatus).toBe(504);
    expect(graph.requests).toHaveLength(1);
  });

  it('does not resend after a 503 error page either', async () => {
    graph.failNext({ kind: 'gateway-error', status: 503 });
    const error = await wa.messages.sendText({ to: '15550001111', body: 'hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.deliveryUnknown).toBe(true);
    expect(error.retryable).toBe(false);
    expect(error.httpStatus).toBe(503);
    expect(graph.requests).toHaveLength(1);
  });
});
