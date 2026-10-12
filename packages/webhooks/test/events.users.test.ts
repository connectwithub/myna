import { describe, expect, it } from 'vitest';
import {
  type EventFor,
  toWebhookEvents,
  type WebhookEvent,
  type WebhookEventName,
} from '../src/index.js';

// Who each message, status and preference event is about: `user`, built from
// the item's own ids and its `value.contacts` entry, business-scoped user id
// first, in the three shapes Meta sends (user id only, both, phone number only);
// and the ids before and after a phone number change on system messages.

const WABA = '200000000000001';
const METADATA = { display_phone_number: '15550000000', phone_number_id: '100000000000001' };
const ITEM_TIME = '1790000000';
const PHONE = '15550001111';
const NEW_PHONE = '15550003333';
const USER_ID = 'US.4821093716550274';
const PARENT_ID = 'US.ENT.7300000000000001';
const NEW_USER_ID = 'US.9900000000000002';
const NEW_PARENT_ID = 'US.ENT.7300000000000002';

function messagesChange(value: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: WABA,
        changes: [
          {
            field: 'messages',
            value: { messaging_product: 'whatsapp', metadata: METADATA, ...value },
          },
        ],
      },
    ],
  };
}

/** The one event a payload makes, checked to have the expected name and no issues. */
function eventOf<N extends WebhookEventName>(name: N, payload: unknown): EventFor<N> {
  const { events, issues } = toWebhookEvents(payload);
  expect(issues).toEqual([]);
  expect(events).toHaveLength(1);
  const event = events[0] as WebhookEvent;
  expect(event.name).toBe(name);
  return event as unknown as EventFor<N>;
}

function text(fields: Record<string, unknown>, contacts?: ReadonlyArray<unknown>) {
  return messagesChange({
    ...(contacts === undefined ? {} : { contacts }),
    messages: [
      { id: 'wamid.in1', timestamp: ITEM_TIME, type: 'text', text: { body: 'Hi' }, ...fields },
    ],
  });
}

function status(fields: Record<string, unknown>, contacts?: ReadonlyArray<unknown>) {
  return messagesChange({
    ...(contacts === undefined ? {} : { contacts }),
    statuses: [{ id: 'wamid.out1', status: 'delivered', timestamp: ITEM_TIME, ...fields }],
  });
}

describe('the sender of a message', () => {
  it('is keyed by the user id when Meta names the sender only by it', () => {
    const contact = {
      profile: { name: 'Test User', username: 'test.user' },
      user_id: USER_ID,
      parent_user_id: PARENT_ID,
    };
    const event = eventOf(
      'message.text',
      text({ from_user_id: USER_ID, from_parent_user_id: PARENT_ID }, [contact]),
    );
    expect(event.user).toEqual({
      key: USER_ID,
      userId: USER_ID,
      parentUserId: PARENT_ID,
      phone: undefined,
      username: 'test.user',
      profileName: 'Test User',
    });
    expect(event.contact).toEqual(contact);
  });

  it('is keyed by the user id, with the phone number, when Meta sends both', () => {
    const contact = {
      profile: { name: 'Test User', username: 'test.user' },
      wa_id: PHONE,
      user_id: USER_ID,
    };
    const event = eventOf('message.text', text({ from: PHONE, from_user_id: USER_ID }, [contact]));
    expect(event.user).toEqual({
      key: USER_ID,
      userId: USER_ID,
      parentUserId: undefined,
      phone: PHONE,
      username: 'test.user',
      profileName: 'Test User',
    });
  });

  it('is keyed by the phone number when Meta sends no user id', () => {
    const event = eventOf(
      'message.text',
      text({ from: PHONE }, [{ profile: { name: 'Test User' }, wa_id: PHONE }]),
    );
    expect(event.user).toEqual({
      key: PHONE,
      userId: undefined,
      parentUserId: undefined,
      phone: PHONE,
      username: undefined,
      profileName: 'Test User',
    });
  });

  it('takes the ids the message leaves out from its contact', () => {
    const contact = { wa_id: PHONE, user_id: USER_ID, parent_user_id: PARENT_ID };
    const fromContact = eventOf('message.text', text({ from: PHONE }, [contact]));
    expect(fromContact.user).toMatchObject({
      key: USER_ID,
      userId: USER_ID,
      parentUserId: PARENT_ID,
      phone: PHONE,
    });
    const phoneFromContact = eventOf('message.text', text({ from_user_id: USER_ID }, [contact]));
    expect(phoneFromContact.user).toMatchObject({ key: USER_ID, phone: PHONE });
  });

  it('prefers the message’s own ids to its contact’s', () => {
    const event = eventOf(
      'message.text',
      text({ from: PHONE, from_user_id: USER_ID, from_parent_user_id: PARENT_ID }, [
        { wa_id: '15550009999', parent_user_id: NEW_PARENT_ID },
      ]),
    );
    expect(event.user).toMatchObject({ phone: PHONE, userId: USER_ID, parentUserId: PARENT_ID });
  });

  it('matches the sender among several contacts by user id, and guesses nothing otherwise', () => {
    const other = { profile: { name: 'Someone Else' }, user_id: NEW_USER_ID };
    const sender = { profile: { name: 'Test User' }, user_id: USER_ID };
    const matched = eventOf('message.text', text({ from_user_id: USER_ID }, [other, sender]));
    expect(matched.user).toMatchObject({ key: USER_ID, profileName: 'Test User' });
    const unmatched = eventOf(
      'message.text',
      text({ from_user_id: 'US.5000000000000003' }, [other, sender]),
    );
    expect(unmatched.contact).toBeUndefined();
    expect(unmatched.user).toMatchObject({ key: 'US.5000000000000003', profileName: undefined });
  });

  it('does not take a lone contact whose user id names someone else', () => {
    const event = eventOf(
      'message.text',
      text({ from_user_id: USER_ID }, [
        { profile: { name: 'Someone Else' }, user_id: NEW_USER_ID },
      ]),
    );
    expect(event.contact).toBeUndefined();
    expect(event.user).toMatchObject({ key: USER_ID, userId: USER_ID, profileName: undefined });
  });

  it('takes a lone contact without ids that contradict the message', () => {
    const contact = { profile: { name: 'Test User' }, wa_id: '5215550001111' };
    const event = eventOf('message.text', text({ from: PHONE }, [contact]));
    expect(event.contact).toEqual(contact);
    expect(event.user).toMatchObject({ key: PHONE, phone: PHONE, profileName: 'Test User' });
  });

  it('is undefined when neither the message nor a contact names the sender', () => {
    const event = eventOf('message.text', text({}));
    expect(event.user).toBeUndefined();
    expect(event).toHaveProperty('user', undefined);
  });

  it('is there on every kind of message', () => {
    const event = eventOf(
      'message.reaction',
      text({
        from_user_id: USER_ID,
        type: 'reaction',
        reaction: { message_id: 'wamid.x', emoji: '👍' },
      }),
    );
    expect(event.user?.key).toBe(USER_ID);
  });
});

describe('the recipient of a status', () => {
  const contact = {
    profile: { name: 'Test User', username: 'test.user' },
    wa_id: PHONE,
    user_id: USER_ID,
  };

  it('comes with its contact and username on a delivered or read status', () => {
    for (const value of ['delivered', 'read'] as const) {
      const event = eventOf(
        `status.${value}`,
        status({ status: value, recipient_id: PHONE, recipient_user_id: USER_ID }, [contact]),
      );
      expect(event.contact).toEqual(contact);
      expect(event.user).toEqual({
        key: USER_ID,
        userId: USER_ID,
        parentUserId: undefined,
        phone: PHONE,
        username: 'test.user',
        profileName: 'Test User',
      });
    }
  });

  it('has both ids on the sent status of a message sent to a phone number', () => {
    const event = eventOf(
      'status.sent',
      status({ status: 'sent', recipient_id: PHONE, recipient_user_id: USER_ID }, [
        { profile: { name: 'Test User' }, wa_id: PHONE, user_id: USER_ID },
      ]),
    );
    expect(event.user).toMatchObject({
      key: USER_ID,
      userId: USER_ID,
      phone: PHONE,
      username: undefined,
    });
  });

  it('is keyed by the user id when the status names the recipient only by it', () => {
    const event = eventOf(
      'status.delivered',
      status({ recipient_user_id: USER_ID, recipient_parent_user_id: PARENT_ID }),
    );
    expect(event.contact).toBeUndefined();
    expect(event.user).toEqual({
      key: USER_ID,
      userId: USER_ID,
      parentUserId: PARENT_ID,
      phone: undefined,
      username: undefined,
      profileName: undefined,
    });
  });

  it('is keyed by the phone number on a failed status of a message sent to a phone number', () => {
    const event = eventOf(
      'status.failed',
      status({ status: 'failed', recipient_id: PHONE, errors: [{ code: 131026 }] }),
    );
    expect(event.contact).toBeUndefined();
    expect(event.user).toMatchObject({ key: PHONE, phone: PHONE, userId: undefined });
  });

  it('matches the recipient among several contacts by user id or phone number', () => {
    const other = { profile: { name: 'Someone Else' }, wa_id: '15550002222', user_id: NEW_USER_ID };
    const byUserId = eventOf(
      'status.read',
      status({ status: 'read', recipient_user_id: USER_ID }, [other, contact]),
    );
    expect(byUserId.contact).toEqual(contact);
    expect(byUserId.user).toMatchObject({ key: USER_ID, phone: PHONE, username: 'test.user' });
    const byPhone = eventOf(
      'status.read',
      status({ status: 'read', recipient_id: PHONE }, [other, contact]),
    );
    expect(byPhone.contact).toEqual(contact);
    expect(byPhone.user?.key).toBe(USER_ID);
  });

  it('is undefined for a status of a message sent to a group, and so is its contact', () => {
    const event = eventOf(
      'status.delivered',
      status({ recipient_id: '120363000000000001', recipient_type: 'group' }, [contact]),
    );
    expect(event.user).toBeUndefined();
    expect(event.contact).toBeUndefined();
    expect(event.recipientId).toBe('120363000000000001');
  });

  it('is built for a status whose recipient_type is individual', () => {
    const event = eventOf(
      'status.delivered',
      status({ recipient_id: PHONE, recipient_type: 'individual' }),
    );
    expect(event.user?.key).toBe(PHONE);
  });
});

describe('the user of a preference change', () => {
  function preference(item: Record<string, unknown>, contacts: ReadonlyArray<unknown>) {
    return {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: WABA,
          changes: [
            {
              field: 'user_preferences',
              value: {
                messaging_product: 'whatsapp',
                metadata: METADATA,
                contacts,
                user_preferences: [
                  { category: 'marketing_messages', value: 'stop', timestamp: 1790000300, ...item },
                ],
              },
            },
          ],
        },
      ],
    };
  }

  it('is keyed by the user id, with the parent id and the profile from the contact', () => {
    const event = eventOf(
      'user.preference',
      preference({ user_id: USER_ID, parent_user_id: PARENT_ID }, [
        {
          profile: { name: 'Test User', username: 'test.user' },
          user_id: USER_ID,
          parent_user_id: PARENT_ID,
        },
      ]),
    );
    expect(event.user).toEqual({
      key: USER_ID,
      userId: USER_ID,
      parentUserId: PARENT_ID,
      phone: undefined,
      username: 'test.user',
      profileName: 'Test User',
    });
    expect(event.key).toBe(`user.preference:${USER_ID}:marketing_messages:stop:1790000300`);
  });

  it('keys the event by the user id even when the wa_id is there', () => {
    const event = eventOf(
      'user.preference',
      preference({ wa_id: PHONE, user_id: USER_ID }, [{ wa_id: PHONE, user_id: USER_ID }]),
    );
    expect(event.user).toMatchObject({ key: USER_ID, phone: PHONE });
    expect(event.key).toBe(`user.preference:${USER_ID}:marketing_messages:stop:1790000300`);
  });

  it('keys an item that has only a wa_id by the user id its contact has', () => {
    const event = eventOf(
      'user.preference',
      preference({ wa_id: PHONE }, [
        { profile: { name: 'Test User' }, wa_id: PHONE, user_id: USER_ID },
      ]),
    );
    expect(event.user).toMatchObject({ key: USER_ID, userId: USER_ID, phone: PHONE });
    expect(event.userId).toBeUndefined();
    expect(event.key).toBe(`user.preference:${USER_ID}:marketing_messages:stop:1790000300`);
  });

  it('keys an item that has only a wa_id by the phone number when its contact has no user id', () => {
    const event = eventOf(
      'user.preference',
      preference({ wa_id: PHONE }, [{ profile: { name: 'Test User' }, wa_id: PHONE }]),
    );
    expect(event.user).toMatchObject({ key: PHONE, userId: undefined, phone: PHONE });
    expect(event.key).toBe(`user.preference:${PHONE}:marketing_messages:stop:1790000300`);
  });
});

describe('a phone number change', () => {
  function system(
    fields: Record<string, unknown>,
    systemFields: Record<string, unknown> | undefined,
  ) {
    return messagesChange({
      messages: [
        {
          id: 'wamid.sys1',
          timestamp: ITEM_TIME,
          type: 'system',
          ...(systemFields === undefined ? {} : { system: systemFields }),
          ...fields,
        },
      ],
    });
  }

  it('reports the ids before and after when the new number can be shared', () => {
    const event = eventOf(
      'message.system',
      system(
        { from: PHONE, from_user_id: USER_ID },
        {
          body: `User changed from ${PHONE} to ${NEW_PHONE}`,
          wa_id: NEW_PHONE,
          user_id: NEW_USER_ID,
          parent_user_id: NEW_PARENT_ID,
          previous_user_id: USER_ID,
          previous_parent_user_id: PARENT_ID,
          type: 'user_changed_number',
        },
      ),
    );
    expect(event.identityChange).toEqual({
      type: 'user_changed_number',
      previous: { userId: USER_ID, parentUserId: PARENT_ID, phone: PHONE },
      current: { userId: NEW_USER_ID, parentUserId: NEW_PARENT_ID, phone: NEW_PHONE },
    });
    // The sender fields name the user as they were; re-key from identityChange.
    expect(event.user).toMatchObject({ key: USER_ID, userId: USER_ID, phone: PHONE });
  });

  it('reports only the new user id when the new number cannot be shared', () => {
    const event = eventOf(
      'message.system',
      system(
        { from_user_id: USER_ID },
        {
          body: `User changed from ${USER_ID} to ${NEW_USER_ID}`,
          user_id: NEW_USER_ID,
          previous_user_id: USER_ID,
          type: 'user_changed_user_id',
        },
      ),
    );
    expect(event.identityChange).toEqual({
      type: 'user_changed_user_id',
      previous: { userId: USER_ID, parentUserId: undefined, phone: undefined },
      current: { userId: NEW_USER_ID, parentUserId: undefined, phone: undefined },
    });
    expect(event.user).toMatchObject({ key: USER_ID, phone: undefined });
  });

  it('takes the new phone number only from system.wa_id, never from the sender', () => {
    const event = eventOf(
      'message.system',
      system(
        { from: PHONE, from_user_id: USER_ID },
        { user_id: NEW_USER_ID, previous_user_id: USER_ID, type: 'user_changed_user_id' },
      ),
    );
    expect(event.identityChange?.previous.phone).toBe(PHONE);
    expect(event.identityChange?.current.phone).toBeUndefined();
  });

  it('is undefined for any other system message', () => {
    const other = eventOf(
      'message.system',
      system(
        { from: PHONE },
        { body: 'Something else happened', type: 'customer_identity_changed' },
      ),
    );
    expect(other.identityChange).toBeUndefined();
    expect(other).toHaveProperty('identityChange', undefined);
    const untyped = eventOf('message.system', system({ from: PHONE }, { body: 'No type' }));
    expect(untyped.identityChange).toBeUndefined();
    const empty = eventOf('message.system', system({ from: PHONE }, undefined));
    expect(empty.identityChange).toBeUndefined();
  });
});
