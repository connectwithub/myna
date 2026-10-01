import { CloudApiClient, LIMITS } from '@mynakit/cloud-api';
import { afterEach, describe, expect, it } from 'vitest';
import { toSendBase } from '../src/tools/inputs.js';
import { SendTextInputSchema, toSendTextInput } from '../src/tools/messages.js';
import { type Harness, startHarness } from './support/harness.js';

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

/** The body of the last request the far side's fake received. */
const lastBody = (h: Harness) => h.graph.requests.at(-1)?.body;

describe('toSendBase', () => {
  it('keeps the recipient and leaves out what was not given', () => {
    expect(toSendBase({ to: '15550001111' })).toEqual({ to: '15550001111' });
    expect(toSendBase({ to: '1', replyTo: 'wamid.A', callbackData: 'cb' })).toEqual({
      to: '1',
      replyTo: 'wamid.A',
      callbackData: 'cb',
    });
    expect(toSendBase({ to: '1', replyTo: undefined })).not.toHaveProperty('replyTo');
  });
});

describe('toSendTextInput', () => {
  it('maps every field of the tool input to sendText’s input', () => {
    expect(
      toSendTextInput({
        to: '1',
        body: 'Hi',
        previewUrl: true,
        replyTo: 'wamid.A',
        callbackData: 'cb',
      }),
    ).toEqual({ to: '1', body: 'Hi', previewUrl: true, replyTo: 'wamid.A', callbackData: 'cb' });
    expect(toSendTextInput({ to: '1', body: 'Hi' })).toEqual({ to: '1', body: 'Hi' });
  });

  it('takes its caps from LIMITS', () => {
    expect(
      SendTextInputSchema.safeParse({ to: '1', body: 'x'.repeat(LIMITS.textBody) }).success,
    ).toBe(true);
    expect(
      SendTextInputSchema.safeParse({ to: '1', body: 'x'.repeat(LIMITS.textBody + 1) }).success,
    ).toBe(false);
    expect(
      SendTextInputSchema.safeParse({
        to: '1',
        body: 'x',
        callbackData: 'c'.repeat(LIMITS.callbackData + 1),
      }).success,
    ).toBe(false);
  });
});

describe('send_text', () => {
  it('sends a text and returns the accepted message', async () => {
    harness = await startHarness();
    const outcome = await harness.call('send_text', { to: '15550001111', body: 'Hello' });
    expect(outcome.isError).toBe(false);
    const accepted = harness.graph.accepted.at(-1);
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      accepted: true,
      deliveryUnknown: false,
      messageId: accepted?.id,
      to: '15550001111',
      waId: '15550001111',
    });
    expect(accepted?.payload).toMatchObject({ type: 'text', text: { body: 'Hello' } });
    expect(outcome.summary).toContain('Acceptance is not delivery');
    expect(outcome.summary).not.toContain('Hello');
  });

  it('sends the same request body as cloud-api’s sendText', async () => {
    harness = await startHarness({ live: true });
    const input = {
      to: '+15550001111',
      body: 'See https://example.com',
      previewUrl: true,
      replyTo: 'wamid.QUOTED',
      callbackData: 'order-42',
    };
    await harness.call('send_text', input);
    const viaTool = lastBody(harness);
    const direct = new CloudApiClient({
      accessToken: harness.graph.accessToken,
      phoneNumberId: harness.graph.phoneNumberId,
      baseUrl: harness.graph.baseUrl,
    });
    await direct.messages.sendText(input);
    expect(viaTool).toEqual(lastBody(harness));
    expect(viaTool).toMatchObject({
      context: { message_id: 'wamid.QUOTED' },
      biz_opaque_callback_data: 'order-42',
      text: { preview_url: true },
    });
  });

  it('refuses input the schema rejects, before any request', async () => {
    harness = await startHarness({ live: true });
    for (const args of [{ to: '15550001111' }, { body: 'Hi' }, { to: '', body: 'Hi' }]) {
      const outcome = await harness.call('send_text', args);
      expect(outcome.isError, JSON.stringify(args)).toBe(true);
    }
    expect(harness.graph.requests).toEqual([]);
  });

  it('reports what only cloud-api rejects as a validation error with a path, before any request', async () => {
    harness = await startHarness({ live: true });
    const outcome = await harness.call('send_text', { to: 'not-a-number', body: 'Hi' });
    expect(outcome.json).toMatchObject({
      error: { kind: 'validation', deliveryUnknown: false, issues: [{ path: ['to'] }] },
    });
    expect(harness.graph.requests).toEqual([]);
  });

  it('reports Meta’s refusal as a meta error, with nothing sent', async () => {
    harness = await startHarness({ live: true, fake: { allowedRecipients: ['15550001111'] } });
    const outcome = await harness.call('send_text', { to: '15550002222', body: 'Hi' });
    expect(outcome.json).toMatchObject({
      error: {
        kind: 'meta',
        code: 131030,
        category: 'recipient',
        retryable: false,
        deliveryUnknown: false,
      },
    });
    expect(outcome.summary).toContain('Nothing was sent.');
  });

  it('makes a dropped send delivery_unknown, after one request', async () => {
    harness = await startHarness({ live: true });
    harness.graph.failNext({ kind: 'drop-connection' });
    const outcome = await harness.call('send_text', { to: '15550001111', body: 'Hi' });
    expect(outcome.json).toMatchObject({
      error: { kind: 'delivery_unknown', deliveryUnknown: true, retryable: false },
    });
    expect(harness.graph.requests).toHaveLength(1);
  });
});
