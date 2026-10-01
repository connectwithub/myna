import { InboundMessageSchema } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { messageEventName } from '../src/events/names.js';
import {
  type EventFor,
  toWebhookEvents,
  type WebhookEvent,
  type WebhookEventName,
} from '../src/index.js';

// How message events derive their fields in the cases around the edges: which
// contact is the sender, replies and referrals, absent optional values, flow
// answers that are not objects, and messages Myna does not model.

const USER = '15550001111';
const DISPLAY = '15550000000';
const METADATA = { display_phone_number: DISPLAY, phone_number_id: '100000000000001' };
const CONTACT = { profile: { name: 'Test User' }, wa_id: USER };
const ITEM_TIME = '1790000000';

function payload(item: Record<string, unknown>, contacts: unknown = [CONTACT]) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '200000000000001',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: METADATA,
              ...(contacts === null ? {} : { contacts }),
              messages: [{ from: USER, id: 'wamid.in1', timestamp: ITEM_TIME, ...item }],
            },
          },
        ],
      },
    ],
  };
}

/**
 * The one event a message makes, checked to have the expected name and no
 * issues. `contacts` is the value's contacts array: the sender by default, and
 * `null` for a value without one.
 */
function eventOf<N extends WebhookEventName>(
  name: N,
  item: Record<string, unknown>,
  contacts: unknown = [CONTACT],
): EventFor<N> {
  const { events, issues } = toWebhookEvents(payload(item, contacts));
  expect(issues).toEqual([]);
  expect(events).toHaveLength(1);
  const event = events[0] as WebhookEvent;
  expect(event.name).toBe(name);
  return event as unknown as EventFor<N>;
}

const TEXT = { type: 'text', text: { body: 'Hello' } };
const flowReply = (nfmReply: Record<string, unknown>) => ({
  type: 'interactive',
  interactive: { type: 'nfm_reply', nfm_reply: nfmReply },
});

describe('the sender of a message event', () => {
  it('is the contact whose wa_id equals from, even among several', () => {
    const other = { profile: { name: 'Someone Else' }, wa_id: '15550002222' };
    const event = eventOf('message.text', TEXT, [other, CONTACT]);
    expect(event.contact).toEqual(CONTACT);
    expect(event.from).toBe(USER);
  });

  it('is the only contact when its wa_id differs from the sender’s number', () => {
    const only = { profile: { name: 'Test User' }, wa_id: '15550009999' };
    expect(eventOf('message.text', TEXT, [only]).contact).toEqual(only);
  });

  it('is undefined with two contacts and none that matches', () => {
    const contacts = [
      { profile: { name: 'One' }, wa_id: '15550002222' },
      { profile: { name: 'Two' }, wa_id: '15550003333' },
    ];
    const event = eventOf('message.text', TEXT, contacts);
    expect(event.contact).toBeUndefined();
    expect(event).toHaveProperty('contact');
  });

  it('is undefined without a contacts array, and with an empty one', () => {
    expect(eventOf('message.text', TEXT, null).contact).toBeUndefined();
    expect(eventOf('message.text', TEXT, []).contact).toBeUndefined();
  });

  it('keeps the contact’s profile name and any identity fields it carries', () => {
    const contact = { ...CONTACT, identity_key_hash: 'aGFzaA==', user_id: 'US.1' };
    expect(eventOf('message.text', TEXT, [contact]).contact).toEqual(contact);
  });
});

describe('replies, forwards and ad referrals', () => {
  it('sets replyTo from context.id', () => {
    const event = eventOf('message.text', {
      ...TEXT,
      context: { from: DISPLAY, id: 'wamid.out1' },
    });
    expect(event.replyTo).toBe('wamid.out1');
  });

  it('leaves replyTo undefined without a context, and without an id in it', () => {
    expect(eventOf('message.text', TEXT).replyTo).toBeUndefined();
    const forwarded = eventOf('message.text', { ...TEXT, context: { forwarded: true } });
    expect(forwarded.replyTo).toBeUndefined();
    expect(forwarded).toHaveProperty('replyTo');
  });

  it('leaves the forwarded flags on the message context', () => {
    const event = eventOf('message.text', {
      ...TEXT,
      context: { forwarded: true, frequently_forwarded: true },
    });
    expect(event.message.context).toEqual({ forwarded: true, frequently_forwarded: true });
  });

  it('exposes the ad a text message came from as referral', () => {
    const referral = {
      source_url: 'https://example.invalid/ad',
      source_id: '900000000000001',
      source_type: 'ad',
      headline: 'Spring sale',
      body: 'Ask us about it',
      media_type: 'image',
      image_url: 'https://example.invalid/ad.jpg',
      ctwa_clid: 'click-1',
      welcome_message: { text: 'Hi, how can we help?' },
      future_field: 'kept',
    };
    const event = eventOf('message.text', { ...TEXT, referral });
    expect(event.referral).toEqual(referral);
    expect(event.message.referral).toBe(event.referral);
  });

  it('exposes a referral on any kind of message', () => {
    const referral = { source_type: 'ad', ctwa_clid: 'click-1' };
    const image = eventOf('message.image', {
      type: 'image',
      image: { id: '300000000000001' },
      referral,
    });
    const reply = eventOf('message.button_reply', {
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Yes' } },
      referral,
    });
    expect(image.referral).toEqual(referral);
    expect(reply.referral).toEqual(referral);
  });

  it('leaves referral undefined when there is none', () => {
    const event = eventOf('message.text', TEXT);
    expect(event.referral).toBeUndefined();
    expect(event).toHaveProperty('referral');
  });
});

describe('optional values of a message kind', () => {
  it('gives voice and animated false when Meta leaves them out', () => {
    const audio = eventOf('message.audio', {
      type: 'audio',
      audio: { id: '300000000000001' },
    });
    const sticker = eventOf('message.sticker', {
      type: 'sticker',
      sticker: { id: '300000000000001' },
    });
    expect(audio.voice).toBe(false);
    expect(sticker.animated).toBe(false);
  });

  it('gives voice and animated false when Meta sends them as false', () => {
    const audio = eventOf('message.audio', {
      type: 'audio',
      audio: { id: '300000000000001', voice: false },
    });
    expect(audio.voice).toBe(false);
  });

  it('gives caption and filename undefined when the media has none', () => {
    const image = eventOf('message.image', { type: 'image', image: { id: '300000000000001' } });
    const document = eventOf('message.document', {
      type: 'document',
      document: { id: '300000000000001' },
    });
    expect(image.caption).toBeUndefined();
    expect(document.caption).toBeUndefined();
    expect(document.filename).toBeUndefined();
    expect(document).toHaveProperty('filename');
  });

  it('takes the media id from the media object and leaves Meta’s url on it', () => {
    const event = eventOf('message.image', {
      type: 'image',
      image: { id: '300000000000001', url: 'https://media.invalid/1', sha256: 'c2hh' },
    });
    expect(event.mediaId).toBe('300000000000001');
    expect(event.message.image).toMatchObject({ url: 'https://media.invalid/1', sha256: 'c2hh' });
  });

  it('gives a reaction without an emoji emoji undefined', () => {
    const event = eventOf('message.reaction', {
      type: 'reaction',
      reaction: { message_id: 'wamid.out1' },
    });
    expect(event.emoji).toBeUndefined();
    expect(event).toHaveProperty('emoji');
    expect(event.targetMessageId).toBe('wamid.out1');
  });

  it('treats an empty emoji as a removed reaction', () => {
    const event = eventOf('message.reaction', {
      type: 'reaction',
      reaction: { message_id: 'wamid.out1', emoji: '' },
    });
    expect(event.emoji).toBeUndefined();
  });

  it('gives a template button without a payload payload undefined', () => {
    const event = eventOf('message.button', { type: 'button', button: { text: 'Stop' } });
    expect(event.payload).toBeUndefined();
    expect(event).toHaveProperty('payload');
    expect(event.text).toBe('Stop');
  });

  it('gives a list reply without a description description undefined', () => {
    const event = eventOf('message.list_reply', {
      type: 'interactive',
      interactive: { type: 'list_reply', list_reply: { id: 'row-1', title: 'One' } },
    });
    expect(event.description).toBeUndefined();
    expect(event.rowId).toBe('row-1');
  });

  it('keeps the id of an edit’s own message apart from the one it edits', () => {
    const event = eventOf('message.edit', {
      id: 'wamid.edit1',
      type: 'edit',
      edit: { original_message_id: 'wamid.original' },
    });
    expect(event.messageId).toBe('wamid.edit1');
    expect(event.key).toBe('message:wamid.edit1');
    expect(event.originalMessageId).toBe('wamid.original');
  });

  it('gives an unsupported message no errors and no type when Meta sends none', () => {
    const event = eventOf('message.unsupported', { type: 'unsupported' });
    expect(event.errors).toEqual([]);
    expect(event.unsupportedType).toBeUndefined();
    expect(event).toHaveProperty('unsupportedType');
  });

  it('classifies every error of an unsupported message, in order', () => {
    const event = eventOf('message.unsupported', {
      type: 'unsupported',
      errors: [{ code: 131051 }, { code: 999999, title: 'New problem' }],
    });
    expect(event.errors.map((error) => [error.code, error.category])).toEqual([
      [131051, 'recipient'],
      [999999, 'permanent'],
    ]);
    expect(event.errors[1]?.title).toBe('New problem');
  });

  it('takes occurredAt from the message timestamp, and leaves it undefined when unreadable', () => {
    expect(eventOf('message.text', TEXT).occurredAt).toEqual(new Date(1790000000 * 1000));
    const unreadable = eventOf('message.text', { ...TEXT, timestamp: 'soon' });
    expect(unreadable.occurredAt).toBeUndefined();
  });
});

describe('flow replies', () => {
  it('parses response_json and takes flowToken from it', () => {
    const event = eventOf(
      'message.flow_reply',
      flowReply({
        name: 'flow',
        body: 'Sent',
        response_json: '{"flow_token":"t-1","rating":"5"}',
      }),
    );
    expect(event.flowToken).toBe('t-1');
    expect(event.response).toEqual({ flow_token: 't-1', rating: '5' });
    expect(event.message.interactive.nfm_reply.response_json).toBe(
      '{"flow_token":"t-1","rating":"5"}',
    );
  });

  it('parses nested answers as they are', () => {
    const event = eventOf(
      'message.flow_reply',
      flowReply({ response_json: '{"flow_token":"t-2","items":[1,2],"extra":{"a":null}}' }),
    );
    expect(event.response).toEqual({ flow_token: 't-2', items: [1, 2], extra: { a: null } });
  });

  it.each([
    ['an array', '[1,2]'],
    ['null', 'null'],
    ['a string', '"x"'],
    ['a number', '5'],
    ['text that is not JSON', 'not json'],
    ['an empty string', ''],
  ])('still produces the event when response_json is %s', (_title, json) => {
    const event = eventOf('message.flow_reply', flowReply({ response_json: json }));
    expect(event.response).toBeUndefined();
    expect(event.flowToken).toBeUndefined();
    expect(event).toHaveProperty('response');
    expect(event).toHaveProperty('flowToken');
  });

  it('leaves flowToken undefined when the answers have none', () => {
    const event = eventOf('message.flow_reply', flowReply({ response_json: '{"rating":"5"}' }));
    expect(event.response).toEqual({ rating: '5' });
    expect(event.flowToken).toBeUndefined();
  });

  it('leaves flowToken undefined when the token is not a string', () => {
    const event = eventOf('message.flow_reply', flowReply({ response_json: '{"flow_token":7}' }));
    expect(event.response).toEqual({ flow_token: 7 });
    expect(event.flowToken).toBeUndefined();
  });

  it('treats a reply with no nfm_reply name as a flow reply', () => {
    const event = eventOf('message.flow_reply', flowReply({ response_json: '{"flow_token":"t"}' }));
    expect(event.flowToken).toBe('t');
  });

  it('turns an nfm_reply of another name into message.unknown with the reply type', () => {
    const event = eventOf(
      'message.unknown',
      flowReply({ name: 'address_message', response_json: '{"values":{"city":"Example"}}' }),
    );
    expect(event.type).toBe('nfm_reply');
    expect(event.message).toMatchObject({
      interactive: { nfm_reply: { name: 'address_message' } },
    });
    expect(event).not.toHaveProperty('flowToken');
  });
});

describe('messages Myna does not model', () => {
  it('turns an undocumented interactive reply into message.unknown with its type', () => {
    const event = eventOf('message.unknown', {
      type: 'interactive',
      interactive: { type: 'future_reply', future_reply: { id: 'x' } },
    });
    expect(event.type).toBe('future_reply');
    expect(event.message).toMatchObject({ interactive: { future_reply: { id: 'x' } } });
  });

  it('turns an undocumented message type into message.unknown with that type', () => {
    const event = eventOf('message.unknown', { type: 'future_type', future_type: { n: 1 } });
    expect(event.type).toBe('future_type');
    expect(event.message).toMatchObject({ future_type: { n: 1 } });
  });

  it('still derives the sender, reply and referral fields of an unknown message', () => {
    const event = eventOf('message.unknown', {
      type: 'future_type',
      context: { id: 'wamid.out1' },
      referral: { ctwa_clid: 'click-1' },
    });
    expect(event.messageId).toBe('wamid.in1');
    expect(event.from).toBe(USER);
    expect(event.contact).toEqual(CONTACT);
    expect(event.replyTo).toBe('wamid.out1');
    expect(event.referral).toEqual({ ctwa_clid: 'click-1' });
  });
});

describe('the name of a message event', () => {
  it.each([
    ['a text', TEXT],
    ['a flow reply with no name', flowReply({ response_json: '{}' })],
    ['an address message', flowReply({ name: 'address_message', response_json: '{}' })],
    ['a flow with an explicit name', flowReply({ name: 'flow', response_json: '{}' })],
    [
      'a list reply',
      {
        type: 'interactive',
        interactive: { type: 'list_reply', list_reply: { id: 'r', title: 'R' } },
      },
    ],
    ['an unknown reply', { type: 'interactive', interactive: { type: 'future_reply' } }],
    ['an unknown type', { type: 'future_type' }],
  ])('is the one messageEventName gives for %s', (_title, item) => {
    const wire = { from: USER, id: 'wamid.in1', timestamp: ITEM_TIME, ...item };
    const { events, issues } = toWebhookEvents(payload(item));
    expect(issues).toEqual([]);
    expect(events[0]?.name).toBe(messageEventName(InboundMessageSchema.parse(wire)));
  });
});
