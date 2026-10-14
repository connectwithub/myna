import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness !== undefined) expectNoSecrets(harness.logs.lines);
  await harness?.close();
  harness = undefined;
});

const TO = '15550001111';
const USER = 'US.abc123';
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** One row per send tool: a minimal valid input, and the `type` the far side must see. */
const SEND_ROWS: ReadonlyArray<{
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly type: string;
  readonly secret: string;
}> = [
  { tool: 'send_text', args: { body: 'Secret hello' }, type: 'text', secret: 'Secret hello' },
  {
    tool: 'send_template',
    args: { name: 'hello_world', language: 'en_US' },
    type: 'template',
    secret: 'zzz',
  },
  {
    tool: 'send_image',
    args: { link: 'https://example.com/a.png', caption: 'Secret caption' },
    type: 'image',
    secret: 'Secret caption',
  },
  {
    tool: 'send_video',
    args: { link: 'https://example.com/a.mp4', caption: 'Secret caption' },
    type: 'video',
    secret: 'Secret caption',
  },
  {
    tool: 'send_document',
    args: { link: 'https://example.com/a.pdf', caption: 'Secret caption', filename: 'a.pdf' },
    type: 'document',
    secret: 'Secret caption',
  },
  { tool: 'send_audio', args: { link: 'https://example.com/a.ogg' }, type: 'audio', secret: 'zzz' },
  {
    tool: 'send_sticker',
    args: { link: 'https://example.com/a.webp' },
    type: 'sticker',
    secret: 'zzz',
  },
  {
    tool: 'send_reply_buttons',
    args: { body: 'Secret question', buttons: [{ id: 'yes', title: 'Yes' }] },
    type: 'interactive',
    secret: 'Secret question',
  },
  {
    tool: 'send_list',
    args: {
      body: 'Secret list',
      buttonText: 'Choose',
      sections: [{ rows: [{ id: 'a', title: 'Alpha' }] }],
    },
    type: 'interactive',
    secret: 'Secret list',
  },
  {
    tool: 'send_cta_url',
    args: {
      body: 'Secret link text',
      displayText: 'Open',
      url: 'https://example.com',
    },
    type: 'interactive',
    secret: 'Secret link text',
  },
  {
    tool: 'send_reaction',
    args: { messageId: 'wamid.RECEIVED', emoji: '👍' },
    type: 'reaction',
    secret: '👍',
  },
  {
    tool: 'send_location',
    args: { latitude: 12.5, longitude: 77.5, name: 'Secret place' },
    type: 'location',
    secret: 'Secret place',
  },
  {
    tool: 'send_contacts',
    args: { contacts: [{ name: { formatted_name: 'Secret Person' } }] },
    type: 'contacts',
    secret: 'Secret Person',
  },
];

describe('the send tools', () => {
  it.each(SEND_ROWS)(
    '$tool is accepted, reports acceptance (not delivery) and never repeats the content',
    async ({ tool, args, type, secret }) => {
      harness = await startHarness();
      const outcome = await harness.call(tool, { to: TO, ...args });
      expect(outcome.isError, outcome.summary).toBe(false);
      const accepted = harness.graph.accepted.at(-1);
      expect(harness.graph.accepted).toHaveLength(1);
      expect(accepted?.payload).toMatchObject({ type, to: TO });
      expect(outcome.structured).toMatchObject({
        mode: 'dry_run',
        accepted: true,
        deliveryUnknown: false,
        messageId: accepted?.id,
        to: TO,
        waId: TO,
      });
      expect(outcome.structured).not.toHaveProperty('recipient');
      expect(outcome.structured).not.toHaveProperty('userId');
      expect(outcome.summary.startsWith('[dry run] ')).toBe(true);
      expect(outcome.summary).toContain('Acceptance is not delivery');
      expect(outcome.summary).not.toContain(secret);
      expect(outcome.json).toEqual(outcome.structured);
    },
  );

  it.each(SEND_ROWS)(
    '$tool is accepted by recipient too, and the result names the user id, not a phone number',
    async ({ tool, args, type, secret }) => {
      harness = await startHarness();
      const outcome = await harness.call(tool, { recipient: USER, ...args });
      expect(outcome.isError, outcome.summary).toBe(false);
      const accepted = harness.graph.accepted.at(-1);
      expect(harness.graph.accepted).toHaveLength(1);
      expect(accepted?.payload).toMatchObject({ type, recipient: USER });
      expect(accepted?.payload).not.toHaveProperty('to');
      expect(outcome.structured).toMatchObject({
        mode: 'dry_run',
        accepted: true,
        deliveryUnknown: false,
        messageId: accepted?.id,
        recipient: USER,
        userId: USER,
      });
      expect(outcome.structured).not.toHaveProperty('to');
      expect(outcome.structured).not.toHaveProperty('waId');
      expect(outcome.summary).not.toContain(secret);
      expect(outcome.json).toEqual(outcome.structured);
    },
  );

  it('covers every tool of the messages toolset except mark_read', () => {
    expect(SEND_ROWS.map((row) => row.tool)).toHaveLength(13);
  });

  it('quotes a message and echoes callback data when asked', async () => {
    harness = await startHarness();
    await harness.call('send_image', {
      to: TO,
      link: 'https://example.com/a.png',
      replyTo: 'wamid.QUOTED',
      callbackData: 'order-7',
    });
    expect(harness.graph.accepted.at(-1)?.payload).toMatchObject({
      context: { message_id: 'wamid.QUOTED' },
      biz_opaque_callback_data: 'order-7',
    });
  });

  it('sends by the id of uploaded media', async () => {
    harness = await startHarness();
    const uploaded = await harness.call('upload_media', {
      mimeType: 'image/png',
      dataBase64: TINY_PNG,
    });
    const mediaId = uploaded.structured?.mediaId;
    const outcome = await harness.call('send_image', { to: TO, mediaId });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(harness.graph.accepted.at(-1)?.payload).toMatchObject({ image: { id: mediaId } });
  });

  it('names a voice message as such and a removed reaction as such', async () => {
    harness = await startHarness();
    const voice = await harness.call('send_audio', {
      to: TO,
      link: 'https://example.com/a.ogg',
      voice: true,
    });
    expect(voice.summary).toContain('Voice message accepted');
    expect(harness.graph.accepted.at(-1)?.payload).toMatchObject({ audio: { voice: true } });
    const removal = await harness.call('send_reaction', {
      to: TO,
      messageId: 'wamid.R',
      emoji: '',
    });
    expect(removal.summary).toContain('Reaction removal accepted');
  });

  it('counts contact cards in the summary without naming them', async () => {
    harness = await startHarness();
    const outcome = await harness.call('send_contacts', {
      to: TO,
      contacts: [{ name: { formatted_name: 'Ada' } }, { name: { formatted_name: 'Grace' } }],
    });
    expect(outcome.summary).toContain('2 contact cards accepted');
    expect(outcome.summary).not.toContain('Ada');
  });

  it('accepts a template with positional, named and component values in the dry run', async () => {
    harness = await startHarness();
    const positional = await harness.call('send_template', {
      to: TO,
      name: 'order_update',
      language: 'en_US',
      body: ['Asha', 'A-1042'],
      buttons: [{ type: 'quick_reply', index: 0, payload: 'track' }],
    });
    expect(positional.isError, positional.summary).toBe(false);
    expect(positional.summary).toContain('Template order_update (en_US) accepted');
    const named = await harness.call('send_template', {
      to: TO,
      name: 'seasonal_offer',
      language: 'en_US',
      body: { first_name: 'Asha' },
      buttons: [{ type: 'url', index: 0, text: 'autumn' }],
    });
    expect(named.isError, named.summary).toBe(false);
    const raw = await harness.call('send_template', {
      to: TO,
      name: 'hello_world',
      language: 'en_US',
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'x' }] }],
    });
    expect(raw.isError, raw.summary).toBe(false);
    expect(harness.graph.accepted).toHaveLength(3);
  });

  it('answers an unknown template with Meta’s 132001', async () => {
    harness = await startHarness();
    const outcome = await harness.call('send_template', {
      to: TO,
      name: 'no_such_template',
      language: 'en_US',
    });
    expect(outcome.json).toMatchObject({
      error: { kind: 'meta', code: 132001, category: 'template', deliveryUnknown: false },
    });
    expect(harness.graph.accepted).toEqual([]);
  });
});

describe('mark_read', () => {
  it('is recorded as a read receipt, not as a send', async () => {
    harness = await startHarness();
    const outcome = await harness.call('mark_read', { messageId: 'wamid.RECEIVED' });
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      messageId: 'wamid.RECEIVED',
      marked: true,
    });
    expect(harness.graph.readReceipts.map((receipt) => receipt.id)).toEqual(['wamid.RECEIVED']);
    expect(harness.graph.accepted).toEqual([]);
    expect(harness.graph.requests.at(-1)?.body).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.RECEIVED',
    });
    expect(outcome.summary).toBe('[dry run] Message wamid.RECEIVED marked as read.');
  });

  it('adds the typing indicator when asked', async () => {
    harness = await startHarness();
    const outcome = await harness.call('mark_read', {
      messageId: 'wamid.RECEIVED',
      typingIndicator: true,
    });
    expect(harness.graph.requests.at(-1)?.body).toMatchObject({
      typing_indicator: { type: 'text' },
    });
    expect(outcome.summary).toContain('typing indicator shown');
  });

  it('is exempt from the allow list and counts against no send window', async () => {
    harness = await startHarness({
      live: true,
      fake: { accessToken: TOKEN_CANARY },
      server: { allowedRecipients: [TO], maxSendsPerMinute: 1 },
    });
    for (const id of ['wamid.A', 'wamid.B']) {
      const outcome = await harness.call('mark_read', { messageId: id });
      expect(outcome.isError, outcome.summary).toBe(false);
    }
    expect(harness.graph.readReceipts).toHaveLength(2);
  });
});

describe('hints', () => {
  it('sets all four hints from the tool table on every message tool', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    const hintsOf = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
    for (const { tool } of SEND_ROWS) {
      expect(hintsOf(tool), tool).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
    }
    expect(hintsOf('mark_read')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it('takes to and recipient on every send tool, and neither on mark_read', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    for (const { tool } of SEND_ROWS) {
      const properties = Object.keys(
        tools.find((t) => t.name === tool)?.inputSchema.properties ?? {},
      );
      expect(properties, tool).toContain('to');
      expect(properties, tool).toContain('recipient');
    }
    const markRead = tools.find((t) => t.name === 'mark_read')?.inputSchema;
    expect(markRead?.required).toEqual(['messageId']);
    expect(Object.keys(markRead?.properties ?? {})).toEqual(['messageId', 'typingIndicator']);
  });

  it('gives send_reaction no replyTo', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    const schema = tools.find((t) => t.name === 'send_reaction')?.inputSchema;
    expect(Object.keys(schema?.properties ?? {}).sort()).toEqual([
      'callbackData',
      'emoji',
      'messageId',
      'recipient',
      'to',
    ]);
  });
});
