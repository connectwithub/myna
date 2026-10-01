import { CloudApiClient } from '@mynakit/cloud-api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

const TO = '+15550001111';
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let harness: Harness;
let direct: CloudApiClient;
let mediaId: string;

beforeEach(async () => {
  harness = await startHarness({ live: true, fake: { accessToken: TOKEN_CANARY } });
  direct = new CloudApiClient({
    accessToken: harness.graph.accessToken,
    phoneNumberId: harness.graph.phoneNumberId,
    businessAccountId: harness.graph.businessAccountId,
    baseUrl: harness.graph.baseUrl,
  });
  const uploaded = await harness.call('upload_media', {
    mimeType: 'image/png',
    dataBase64: TINY_PNG,
  });
  mediaId = String(uploaded.structured?.mediaId);
});

afterEach(async () => {
  expectNoSecrets(harness.logs.lines);
  await harness.close();
});

interface Row {
  readonly name: string;
  readonly tool: string;
  readonly args: (id: string) => Record<string, unknown>;
  readonly viaHelper: (client: CloudApiClient, id: string) => Promise<unknown>;
}

const LINK = 'https://example.com/media';
const common = { to: TO, replyTo: 'wamid.QUOTED', callbackData: 'cb-1' } as const;

const ROWS: ReadonlyArray<Row> = [
  {
    name: 'text with every option',
    tool: 'send_text',
    args: () => ({ ...common, body: 'See https://example.com', previewUrl: true }),
    viaHelper: (c) =>
      c.messages.sendText({ ...common, body: 'See https://example.com', previewUrl: true }),
  },
  {
    name: 'image by media id with a caption, quoting and callback data',
    tool: 'send_image',
    args: (id) => ({ ...common, mediaId: id, caption: 'Look' }),
    viaHelper: (c, id) => c.messages.sendImage({ ...common, id, caption: 'Look' }),
  },
  {
    name: 'image by link',
    tool: 'send_image',
    args: () => ({ to: TO, link: `${LINK}.png` }),
    viaHelper: (c) => c.messages.sendImage({ to: TO, link: `${LINK}.png` }),
  },
  {
    name: 'video by media id',
    tool: 'send_video',
    args: (id) => ({ to: TO, mediaId: id }),
    viaHelper: (c, id) => c.messages.sendVideo({ to: TO, id }),
  },
  {
    name: 'video by link with a caption',
    tool: 'send_video',
    args: () => ({ to: TO, link: `${LINK}.mp4`, caption: 'Clip' }),
    viaHelper: (c) => c.messages.sendVideo({ to: TO, link: `${LINK}.mp4`, caption: 'Clip' }),
  },
  {
    name: 'document by link with a caption and a file name',
    tool: 'send_document',
    args: () => ({ ...common, link: `${LINK}.pdf`, caption: 'Invoice', filename: 'invoice.pdf' }),
    viaHelper: (c) =>
      c.messages.sendDocument({
        ...common,
        link: `${LINK}.pdf`,
        caption: 'Invoice',
        filename: 'invoice.pdf',
      }),
  },
  {
    name: 'document by media id',
    tool: 'send_document',
    args: (id) => ({ to: TO, mediaId: id }),
    viaHelper: (c, id) => c.messages.sendDocument({ to: TO, id }),
  },
  {
    name: 'audio as a voice message',
    tool: 'send_audio',
    args: (id) => ({ to: TO, mediaId: id, voice: true }),
    viaHelper: (c, id) => c.messages.sendAudio({ to: TO, id, voice: true }),
  },
  {
    name: 'audio by link',
    tool: 'send_audio',
    args: () => ({ to: TO, link: `${LINK}.ogg` }),
    viaHelper: (c) => c.messages.sendAudio({ to: TO, link: `${LINK}.ogg` }),
  },
  {
    name: 'sticker by media id',
    tool: 'send_sticker',
    args: (id) => ({ ...common, mediaId: id }),
    viaHelper: (c, id) => c.messages.sendSticker({ ...common, id }),
  },
  {
    name: 'sticker by link',
    tool: 'send_sticker',
    args: () => ({ to: TO, link: `${LINK}.webp` }),
    viaHelper: (c) => c.messages.sendSticker({ to: TO, link: `${LINK}.webp` }),
  },
  {
    name: 'template without variables',
    tool: 'send_template',
    args: () => ({ to: TO, name: 'hello_world', language: 'en_US' }),
    viaHelper: (c) => c.messages.sendTemplate({ to: TO, name: 'hello_world', language: 'en_US' }),
  },
  {
    name: 'template with a text header, a positional body and every button type',
    tool: 'send_template',
    args: () => ({
      ...common,
      name: 'promo',
      language: 'en_US',
      header: { type: 'text', text: 'Autumn' },
      body: ['Asha', 'A-1042'],
      buttons: [
        { type: 'quick_reply', index: 0, payload: 'track' },
        { type: 'url', index: 1, text: 'autumn' },
        { type: 'copy_code', index: 2, couponCode: 'SAVE10' },
        { type: 'flow', index: 3, flowToken: 'tok', flowActionData: { screen: 'HOME' } },
      ],
    }),
    viaHelper: (c) =>
      c.messages.sendTemplate({
        ...common,
        name: 'promo',
        language: 'en_US',
        header: { type: 'text', text: 'Autumn' },
        body: ['Asha', 'A-1042'],
        buttons: [
          { type: 'quick_reply', index: 0, payload: 'track' },
          { type: 'url', index: 1, text: 'autumn' },
          { type: 'copy_code', index: 2, couponCode: 'SAVE10' },
          { type: 'flow', index: 3, flowToken: 'tok', flowActionData: { screen: 'HOME' } },
        ],
      }),
  },
  {
    name: 'template with named variables in the header, body and a URL button',
    tool: 'send_template',
    args: () => ({
      to: TO,
      name: 'seasonal_offer',
      language: 'en_US',
      header: { type: 'text', text: 'Autumn', parameterName: 'season' },
      body: { first_name: 'Asha', code: 'X1' },
      buttons: [{ type: 'url', index: 0, text: 'autumn', parameterName: 'slug' }],
    }),
    viaHelper: (c) =>
      c.messages.sendTemplate({
        to: TO,
        name: 'seasonal_offer',
        language: 'en_US',
        header: { type: 'text', text: 'Autumn', parameterName: 'season' },
        body: { first_name: 'Asha', code: 'X1' },
        buttons: [{ type: 'url', index: 0, text: 'autumn', parameterName: 'slug' }],
      }),
  },
  {
    name: 'template with an image header by media id',
    tool: 'send_template',
    args: (id) => ({
      to: TO,
      name: 't',
      language: 'en_US',
      header: { type: 'image', mediaId: id },
    }),
    viaHelper: (c, id) =>
      c.messages.sendTemplate({
        to: TO,
        name: 't',
        language: 'en_US',
        header: { type: 'image', id },
      }),
  },
  {
    name: 'template with an image header by link',
    tool: 'send_template',
    args: () => ({
      to: TO,
      name: 't',
      language: 'en_US',
      header: { type: 'image', link: `${LINK}.png` },
    }),
    viaHelper: (c) =>
      c.messages.sendTemplate({
        to: TO,
        name: 't',
        language: 'en_US',
        header: { type: 'image', link: `${LINK}.png` },
      }),
  },
  {
    name: 'template with a video header',
    tool: 'send_template',
    args: (id) => ({
      to: TO,
      name: 't',
      language: 'en_US',
      header: { type: 'video', mediaId: id },
    }),
    viaHelper: (c, id) =>
      c.messages.sendTemplate({
        to: TO,
        name: 't',
        language: 'en_US',
        header: { type: 'video', id },
      }),
  },
  {
    name: 'template with a document header and a file name',
    tool: 'send_template',
    args: () => ({
      to: TO,
      name: 't',
      language: 'en_US',
      header: { type: 'document', link: `${LINK}.pdf`, filename: 'terms.pdf' },
    }),
    viaHelper: (c) =>
      c.messages.sendTemplate({
        to: TO,
        name: 't',
        language: 'en_US',
        header: { type: 'document', link: `${LINK}.pdf`, filename: 'terms.pdf' },
      }),
  },
  {
    name: 'template with a location header',
    tool: 'send_template',
    args: () => ({
      to: TO,
      name: 't',
      language: 'en_US',
      header: {
        type: 'location',
        latitude: 12.97,
        longitude: 77.59,
        name: 'Shop',
        address: 'MG Road',
      },
    }),
    viaHelper: (c) =>
      c.messages.sendTemplate({
        to: TO,
        name: 't',
        language: 'en_US',
        header: {
          type: 'location',
          latitude: 12.97,
          longitude: 77.59,
          name: 'Shop',
          address: 'MG Road',
        },
      }),
  },
  {
    name: 'template with Meta’s components array',
    tool: 'send_template',
    args: () => ({
      to: TO,
      name: 't',
      language: 'en_US',
      components: [
        {
          type: 'body',
          parameters: [
            {
              type: 'currency',
              currency: { fallback_value: '$1', code: 'USD', amount_1000: 1000 },
            },
          ],
        },
      ],
    }),
    viaHelper: (c) =>
      c.messages.sendTemplate({
        to: TO,
        name: 't',
        language: 'en_US',
        components: [
          {
            type: 'body',
            parameters: [
              {
                type: 'currency',
                currency: { fallback_value: '$1', code: 'USD', amount_1000: 1000 },
              },
            ],
          },
        ],
      }),
  },
  {
    name: 'reply buttons with a media header and a footer',
    tool: 'send_reply_buttons',
    args: (id) => ({
      ...common,
      body: 'Pick one',
      buttons: [
        { id: 'a', title: 'Alpha' },
        { id: 'b', title: 'Beta' },
      ],
      header: { type: 'image', mediaId: id },
      footer: 'Footer',
    }),
    viaHelper: (c, id) =>
      c.messages.sendReplyButtons({
        ...common,
        body: 'Pick one',
        buttons: [
          { id: 'a', title: 'Alpha' },
          { id: 'b', title: 'Beta' },
        ],
        header: { type: 'image', id },
        footer: 'Footer',
      }),
  },
  {
    name: 'reply buttons with a text header',
    tool: 'send_reply_buttons',
    args: () => ({
      to: TO,
      body: 'Pick one',
      buttons: [{ id: 'a', title: 'Alpha' }],
      header: { type: 'text', text: 'Header' },
    }),
    viaHelper: (c) =>
      c.messages.sendReplyButtons({
        to: TO,
        body: 'Pick one',
        buttons: [{ id: 'a', title: 'Alpha' }],
        header: { type: 'text', text: 'Header' },
      }),
  },
  {
    name: 'a list of two sections with a header and a footer',
    tool: 'send_list',
    args: () => ({
      ...common,
      body: 'Choose',
      buttonText: 'Open',
      sections: [
        { title: 'Fruit', rows: [{ id: 'a', title: 'Apple', description: 'Red' }] },
        {
          title: 'Veg',
          rows: [
            { id: 'b', title: 'Beet' },
            { id: 'c', title: 'Carrot' },
          ],
        },
      ],
      header: 'Menu',
      footer: 'Footer',
    }),
    viaHelper: (c) =>
      c.messages.sendList({
        ...common,
        body: 'Choose',
        buttonText: 'Open',
        sections: [
          { title: 'Fruit', rows: [{ id: 'a', title: 'Apple', description: 'Red' }] },
          {
            title: 'Veg',
            rows: [
              { id: 'b', title: 'Beet' },
              { id: 'c', title: 'Carrot' },
            ],
          },
        ],
        header: 'Menu',
        footer: 'Footer',
      }),
  },
  {
    name: 'a link button with a header and a footer',
    tool: 'send_cta_url',
    args: () => ({
      ...common,
      body: 'Visit us',
      displayText: 'Open',
      url: 'https://example.com',
      header: { type: 'document', link: `${LINK}.pdf` },
      footer: 'Footer',
    }),
    viaHelper: (c) =>
      c.messages.sendCtaUrl({
        ...common,
        body: 'Visit us',
        displayText: 'Open',
        url: 'https://example.com',
        header: { type: 'document', link: `${LINK}.pdf` },
        footer: 'Footer',
      }),
  },
  {
    name: 'a link button with a text header',
    tool: 'send_cta_url',
    args: () => ({
      to: TO,
      body: 'Visit us',
      displayText: 'Open',
      url: 'https://example.com',
      header: { type: 'text', text: 'Hi' },
    }),
    viaHelper: (c) =>
      c.messages.sendCtaUrl({
        to: TO,
        body: 'Visit us',
        displayText: 'Open',
        url: 'https://example.com',
        header: { type: 'text', text: 'Hi' },
      }),
  },
  {
    name: 'a reaction with an empty emoji and callback data',
    tool: 'send_reaction',
    args: () => ({ to: TO, callbackData: 'cb-1', messageId: 'wamid.R', emoji: '' }),
    viaHelper: (c) =>
      c.messages.sendReaction({ to: TO, callbackData: 'cb-1', messageId: 'wamid.R', emoji: '' }),
  },
  {
    name: 'a reaction with an emoji',
    tool: 'send_reaction',
    args: () => ({ to: TO, messageId: 'wamid.R', emoji: '❤️' }),
    viaHelper: (c) => c.messages.sendReaction({ to: TO, messageId: 'wamid.R', emoji: '❤️' }),
  },
  {
    name: 'a location with a name and an address',
    tool: 'send_location',
    args: () => ({
      ...common,
      latitude: 12.97,
      longitude: 77.59,
      name: 'Shop',
      address: 'MG Road',
    }),
    viaHelper: (c) =>
      c.messages.sendLocation({
        ...common,
        latitude: 12.97,
        longitude: 77.59,
        name: 'Shop',
        address: 'MG Road',
      }),
  },
  {
    name: 'a bare location',
    tool: 'send_location',
    args: () => ({ to: TO, latitude: -33.9, longitude: 151.2 }),
    viaHelper: (c) => c.messages.sendLocation({ to: TO, latitude: -33.9, longitude: 151.2 }),
  },
  {
    name: 'a contact card with extra fields',
    tool: 'send_contacts',
    args: () => ({
      ...common,
      contacts: [
        {
          name: { formatted_name: 'Ada Lovelace', first_name: 'Ada', last_name: 'Lovelace' },
          phones: [{ phone: '+15551230000', type: 'WORK', wa_id: '15551230000' }],
          emails: [{ email: 'ada@example.com', type: 'WORK' }],
          org: { company: 'Analytical Engines', title: 'Countess' },
          addresses: [{ city: 'London', country: 'UK', type: 'HOME' }],
          urls: [{ url: 'https://example.com/ada' }],
          birthday: '1815-12-10',
        },
      ],
    }),
    viaHelper: (c) =>
      c.messages.sendContacts({
        ...common,
        contacts: [
          {
            name: { formatted_name: 'Ada Lovelace', first_name: 'Ada', last_name: 'Lovelace' },
            phones: [{ phone: '+15551230000', type: 'WORK', wa_id: '15551230000' }],
            emails: [{ email: 'ada@example.com', type: 'WORK' }],
            org: { company: 'Analytical Engines', title: 'Countess' },
            addresses: [{ city: 'London', country: 'UK', type: 'HOME' }],
            urls: [{ url: 'https://example.com/ada' }],
            birthday: '1815-12-10',
          },
        ],
      }),
  },
  {
    name: 'mark as read',
    tool: 'mark_read',
    args: () => ({ messageId: 'wamid.RECEIVED' }),
    viaHelper: (c) => c.messages.markRead({ messageId: 'wamid.RECEIVED' }),
  },
  {
    name: 'mark as read with the typing indicator',
    tool: 'mark_read',
    args: () => ({ messageId: 'wamid.RECEIVED', typingIndicator: true }),
    viaHelper: (c) => c.messages.markRead({ messageId: 'wamid.RECEIVED', typingIndicator: true }),
  },
];

describe('the message tools and cloud-api’s helpers', () => {
  it.each(ROWS)('send the same request body for $name', async (row) => {
    const requestsBefore = harness.graph.requests.length;
    const outcome = await harness.call(row.tool, row.args(mediaId));
    expect(outcome.isError, outcome.summary).toBe(false);
    expectNoSecrets(outcome.result);
    expect(harness.graph.requests).toHaveLength(requestsBefore + 1);
    const viaTool = harness.graph.requests.at(-1)?.body;

    await row.viaHelper(direct, mediaId);
    expect(harness.graph.requests).toHaveLength(requestsBefore + 2);
    const viaHelper = harness.graph.requests.at(-1)?.body;

    expect(viaTool).toEqual(viaHelper);
  });

  it('cover every send tool and mark_read', () => {
    const tools = new Set(ROWS.map((row) => row.tool));
    expect([...tools].sort()).toEqual(
      [
        'mark_read',
        'send_audio',
        'send_contacts',
        'send_cta_url',
        'send_document',
        'send_image',
        'send_list',
        'send_location',
        'send_reaction',
        'send_reply_buttons',
        'send_sticker',
        'send_template',
        'send_text',
        'send_video',
      ].sort(),
    );
  });
});
