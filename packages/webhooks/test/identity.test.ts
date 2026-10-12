import type { MessagesApi, SendTarget, SendTextInput } from '@mynakit/cloud-api';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { userOf } from '../src/events/identity.js';
import { identifyUser, sendTargetOf, type UserIdentity } from '../src/index.js';

const PHONE = '15550001111';
const USER_ID = 'US.4821093716550274';
const PARENT_ID = 'US.ENT.7300000000000001';

describe('identifyUser', () => {
  it('keys a user named only by a business-scoped user id by that id', () => {
    expect(identifyUser({ userId: USER_ID, username: 'test.user' })).toEqual({
      key: USER_ID,
      userId: USER_ID,
      parentUserId: undefined,
      phone: undefined,
      username: 'test.user',
      profileName: undefined,
    });
  });

  it('keys a user with both ids by the user id, and keeps the phone number', () => {
    const user = identifyUser({
      userId: USER_ID,
      parentUserId: PARENT_ID,
      phone: PHONE,
      profileName: 'Test User',
    });
    expect(user).toEqual({
      key: USER_ID,
      userId: USER_ID,
      parentUserId: PARENT_ID,
      phone: PHONE,
      username: undefined,
      profileName: 'Test User',
    });
  });

  it('keys a user named only by a phone number by the phone number', () => {
    expect(identifyUser({ phone: PHONE })).toMatchObject({
      key: PHONE,
      userId: undefined,
      phone: PHONE,
    });
  });

  it('is undefined without a user id and a phone number, whatever else is known', () => {
    expect(identifyUser({})).toBeUndefined();
    expect(
      identifyUser({ parentUserId: PARENT_ID, username: 'test.user', profileName: 'Test User' }),
    ).toBeUndefined();
  });

  it('treats an empty string as absent', () => {
    expect(identifyUser({ userId: '', phone: PHONE, username: '' })).toMatchObject({
      key: PHONE,
      userId: undefined,
      username: undefined,
    });
    expect(identifyUser({ userId: '', phone: '' })).toBeUndefined();
  });

  it('sets every field, so an absent one is undefined rather than missing', () => {
    expect(Object.keys(identifyUser({ phone: PHONE }) ?? {}).sort()).toEqual(
      ['key', 'parentUserId', 'phone', 'profileName', 'userId', 'username'].sort(),
    );
  });
});

describe('userOf', () => {
  const contact = { profile: { name: 'Test User' }, wa_id: PHONE, user_id: USER_ID };

  it('takes each id the item leaves out from its contact', () => {
    expect(userOf({ userId: undefined, parentUserId: undefined, phone: PHONE }, contact)).toEqual({
      key: USER_ID,
      userId: USER_ID,
      parentUserId: undefined,
      phone: PHONE,
      username: undefined,
      profileName: 'Test User',
    });
  });

  it('takes an id the item sends as an empty string from its contact', () => {
    const user = userOf(
      { userId: '', parentUserId: '', phone: '' },
      { ...contact, parent_user_id: PARENT_ID },
    );
    expect(user).toMatchObject({ key: USER_ID, userId: USER_ID, parentUserId: PARENT_ID });
    expect(user?.phone).toBe(PHONE);
  });

  it('prefers an id the item has over the contact’s', () => {
    expect(
      userOf({ userId: undefined, parentUserId: undefined, phone: '15550002222' }, contact),
    ).toMatchObject({ userId: USER_ID, phone: '15550002222' });
  });

  it('is undefined when neither the item nor the contact has an id', () => {
    expect(
      userOf(
        { userId: '', parentUserId: undefined, phone: '' },
        { profile: { name: 'Test User' } },
      ),
    ).toBeUndefined();
  });
});

describe('sendTargetOf', () => {
  const known = (fields: Parameters<typeof identifyUser>[0]) =>
    identifyUser(fields) as UserIdentity;

  it('sends to the phone number when it is known', () => {
    expect(sendTargetOf(known({ phone: PHONE }))).toEqual({ to: PHONE });
    expect(sendTargetOf(known({ userId: USER_ID, phone: PHONE }))).toEqual({ to: PHONE });
  });

  it('sends to the business-scoped user id when there is no phone number', () => {
    expect(sendTargetOf(known({ userId: USER_ID, parentUserId: PARENT_ID }))).toEqual({
      recipient: USER_ID,
    });
  });

  it('never sets both targets', () => {
    for (const user of [known({ phone: PHONE }), known({ userId: USER_ID })]) {
      expect(Object.keys(sendTargetOf(user))).toHaveLength(1);
    }
  });

  it('gives a target a send takes', () => {
    expectTypeOf(sendTargetOf).returns.toEqualTypeOf<SendTarget>();
    const input = { ...sendTargetOf(known({ userId: USER_ID })), body: 'Hello' };
    expectTypeOf(input).toExtend<SendTextInput>();
    expectTypeOf(input).toExtend<Parameters<MessagesApi['sendText']>[0]>();
  });
});
