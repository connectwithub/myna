import { describe, expect, it, vi } from 'vitest';
import { CloudApiClient, ValidationError } from '../src/index.js';

function client() {
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          messaging_product: 'whatsapp',
          contacts: [{ input: '15551234567', wa_id: '15551234567' }],
          messages: [{ id: 'wamid.ABC' }],
        }),
        { status: 200 },
      ),
  );
  const wa = new CloudApiClient({ accessToken: 't', phoneNumberId: '123', fetch, retry: false });
  const sentBody = () =>
    JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
  return { wa, fetch, sentBody };
}

describe('CloudApiClient', () => {
  it('requires a phone number id', () => {
    expect(() => new CloudApiClient({ accessToken: 't', phoneNumberId: '' })).toThrow(
      'phoneNumberId is required',
    );
  });
});

describe('messages.sendText', () => {
  it("builds Meta's text payload and returns the message id", async () => {
    const { wa, fetch, sentBody } = client();
    const sent = await wa.messages.sendText({ to: '+15551234567', body: 'Hello' });

    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://graph.facebook.com/v25.0/123/messages',
    );
    expect(sentBody()).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '+15551234567',
      type: 'text',
      text: { body: 'Hello' },
    });
    expect(sent).toMatchObject({ id: 'wamid.ABC', waId: '15551234567', messageStatus: undefined });
  });

  it('adds preview, reply context and callback data when given', async () => {
    const { wa, sentBody } = client();
    await wa.messages.sendText({
      to: '15551234567',
      body: 'See https://example.com',
      previewUrl: true,
      replyTo: 'wamid.PREV',
      callbackData: 'order-42',
    });
    expect(sentBody()).toMatchObject({
      text: { body: 'See https://example.com', preview_url: true },
      context: { message_id: 'wamid.PREV' },
      biz_opaque_callback_data: 'order-42',
    });
  });

  it.each([
    ['an empty body', { to: '15551234567', body: '' }],
    ['a body over 4096 characters', { to: '15551234567', body: 'x'.repeat(4097) }],
    ['a recipient with letters', { to: 'not-a-number', body: 'hi' }],
    ['a recipient that is too short', { to: '123', body: 'hi' }],
  ])('rejects %s without calling Meta', async (_label, input) => {
    const { wa, fetch } = client();
    await expect(wa.messages.sendText(input)).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports where validation failed', async () => {
    const { wa } = client();
    const error = await wa.messages.sendText({ to: '15551234567', body: '' }).catch((e) => e);
    expect(error.issues[0].path).toEqual(['text', 'body']);
  });
});

describe('messages.send', () => {
  it('passes unknown fields through to Meta', async () => {
    const { wa, sentBody } = client();
    await wa.messages.send({
      messaging_product: 'whatsapp',
      to: '15551234567',
      type: 'text',
      text: { body: 'hi' },
      future_field: 1,
    } as never);
    expect(sentBody().future_field).toBe(1);
  });
});
