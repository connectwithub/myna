import { describe, expect, it } from 'vitest';
import { BusinessScopedUserIdSchema, RecipientSchema } from '../../src/schemas/messages.js';
import { FAKE_DEFAULTS } from '../../src/testing/state.js';
import { PLACEHOLDERS, scrub } from './scrub.js';

// Synthetic values only. The token is assembled at runtime so no token-shaped
// literal sits in the source.
const TOKEN = `EAA${'Synthetic0token1Value2'.repeat(3)}`;
const PHONE_NUMBER_ID = '123456789012345';
const BUSINESS_ACCOUNT_ID = '987654321098765';
const MEDIA_ID = '555666777888999';
const UPLOADED_MEDIA_ID = '555666777888000';
const TEMPLATE_ID = '111222333444555';
const RECIPIENT = '+447700900123';
const USER_ID = 'BR.7710439921650833';
const OTHER_USER_ID = 'BR.5503917264810952';
const PARENT_USER_ID = 'BR.ENT.9016283745102268';
const WAMID = 'wamid.HBgMNDQ3NzAwOTAwMTIzFQIAERgSQTFCMkMzRDRFNUY2QTdCOEM5AA==';
const DISPLAY_NUMBER = '+1 555-765-4321';
const VERIFIED_NAME = 'Synthetic Shop';
const MEDIA_URL = `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${MEDIA_ID}&ext=1&hash=AbC`;
const FBTRACE_ID = 'AbCdEfGhIjKlMnOp';
const HEADER_HANDLE =
  'https://scontent.whatsapp.net/v/t61.29466-34/12345_n.jpg?ccb=1-7&oh=01_Signed&oe=6A1B2C3D';

const secrets = {
  accessToken: TOKEN,
  phoneNumberId: PHONE_NUMBER_ID,
  businessAccountId: BUSINESS_ACCOUNT_ID,
  to: RECIPIENT,
};

function recorded() {
  return {
    send: {
      messaging_product: 'whatsapp',
      contacts: [{ input: RECIPIENT, wa_id: RECIPIENT.slice(1) }],
      messages: [{ id: WAMID, message_status: 'accepted' }],
    },
    media: {
      messaging_product: 'whatsapp',
      url: MEDIA_URL,
      mime_type: 'image/png',
      sha256: 'c0ffee',
      file_size: 3,
      id: MEDIA_ID,
    },
    upload: { id: UPLOADED_MEDIA_ID },
    template: {
      name: 'order_update',
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Hi' }],
      future_field: { kept: true },
      id: TEMPLATE_ID,
    },
    mediaTemplate: {
      name: 'spring_sale',
      language: 'en_US',
      status: 'APPROVED',
      category: 'MARKETING',
      components: [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: [HEADER_HANDLE] } },
        { type: 'BODY', text: 'Sale' },
      ],
      id: '111222333444666',
    },
    phoneNumber: {
      id: PHONE_NUMBER_ID,
      display_phone_number: DISPLAY_NUMBER,
      verified_name: VERIFIED_NAME,
      quality_rating: 'GREEN',
    },
    error: {
      error: {
        message: `Unsupported get request. Object with ID '${BUSINESS_ACCOUNT_ID}' does not exist`,
        type: 'GraphMethodException',
        code: 100,
        error_subcode: 33,
        fbtrace_id: FBTRACE_ID,
      },
    },
    paging: {
      cursors: { before: 'QVFIUmJlZm9yZQ', after: 'QVFIUmFmdGVy' },
      next: `https://graph.facebook.com/v25.0/${BUSINESS_ACCOUNT_ID}/message_templates?access_token=${TOKEN}&after=QVFIUmFmdGVy`,
    },
  };
}

describe('scrub', () => {
  it('removes every private value from a recorded response', () => {
    const text = JSON.stringify(scrub(recorded(), secrets));
    for (const value of [
      TOKEN,
      PHONE_NUMBER_ID,
      BUSINESS_ACCOUNT_ID,
      MEDIA_ID,
      UPLOADED_MEDIA_ID,
      TEMPLATE_ID,
      RECIPIENT.slice(1),
      WAMID,
      DISPLAY_NUMBER,
      VERIFIED_NAME,
      'lookaside.fbsbx.com',
      FBTRACE_ID,
      'QVFIUmFmdGVy',
      'scontent.whatsapp.net',
    ]) {
      expect(text).not.toContain(value);
    }
  });

  it('maps ids to the fake Graph API defaults', () => {
    const out = scrub(recorded(), secrets);
    expect(out.phoneNumber.id).toBe(FAKE_DEFAULTS.phoneNumberId);
    expect(out.error.error.message).toContain(FAKE_DEFAULTS.businessAccountId);
    expect(out.media.id).toBe('300000000000001');
    expect(out.upload.id).toBe('300000000000002');
    expect(out.template.id).toBe('400000000000001');
  });

  it('uses fixed placeholders for numbers, names, URLs and traces', () => {
    const out = scrub(recorded(), secrets);
    expect(out.send.contacts[0]).toEqual({ input: '+15550001111', wa_id: '15550001111' });
    expect(out.send.messages[0]?.id).toBe('wamid.scrubbed1');
    expect(out.phoneNumber).toMatchObject({
      display_phone_number: PLACEHOLDERS.displayPhoneNumber,
      verified_name: PLACEHOLDERS.verifiedName,
    });
    expect(out.media.url).toBe('https://media.invalid/1');
    expect(out.error.error.fbtrace_id).toBe(PLACEHOLDERS.fbtraceId);
    expect(out.paging).toEqual({
      cursors: { before: 'scrubbed-cursor-1', after: 'scrubbed-cursor-2' },
      next: 'https://graph.invalid/paging/next',
    });
  });

  it('replaces template header samples with one fixed placeholder', () => {
    const out = scrub(recorded(), secrets);
    expect(out.mediaTemplate.components[0]).toEqual({
      type: 'HEADER',
      format: 'IMAGE',
      example: { header_handle: [PLACEHOLDERS.headerHandle] },
    });

    const two = scrub({ example: { header_handle: [HEADER_HANDLE, `${HEADER_HANDLE}&n=2`] } });
    expect(two.example.header_handle).toEqual([
      PLACEHOLDERS.headerHandle,
      PLACEHOLDERS.headerHandle,
    ]);
  });

  it('replaces the unlisted recipient wherever it appears', () => {
    const out = scrub(
      { error: { message: '(#131030) 447700900999 is not in the allowed list', code: 131030 } },
      { unlistedTo: '+447700900999' },
    );
    expect(out.error.message).toBe('(#131030) 15550001111 is not in the allowed list');
  });

  it('leaves a header_handle outside an example alone', () => {
    expect(scrub({ header_handle: 'kept' })).toEqual({ header_handle: 'kept' });
  });

  it('gives the same output on every run', () => {
    expect(scrub(recorded(), secrets)).toEqual(scrub(recorded(), secrets));
  });

  it('keeps everything that is not private, unknown fields included', () => {
    const out = scrub(recorded(), secrets);
    expect(out.media).toMatchObject({ mime_type: 'image/png', sha256: 'c0ffee', file_size: 3 });
    expect(out.template).toMatchObject({
      name: 'order_update',
      language: 'en_US',
      components: [{ type: 'BODY', text: 'Hi' }],
      future_field: { kept: true },
    });
    expect(out.error.error).toMatchObject({ code: 100, error_subcode: 33 });
  });

  it('replaces a token-shaped string even when the token was not given', () => {
    const out = scrub({ note: `bearer ${TOKEN}` });
    expect(out.note).toBe(`bearer ${PLACEHOLDERS.accessToken}`);
  });

  it('does not change its input', () => {
    const input = recorded();
    scrub(input, secrets);
    expect(input).toEqual(recorded());
  });

  it('ignores empty secrets and replaces short ones only as whole values', () => {
    const out = scrub(
      { id: '42', message: '(#100) 42 is not valid', name: 'x' },
      { accessToken: '', phoneNumberId: '42' },
    );
    expect(out).toEqual({
      id: FAKE_DEFAULTS.phoneNumberId,
      message: '(#100) 42 is not valid',
      name: 'x',
    });
  });
});

describe('scrub of business-scoped user ids', () => {
  const sentToUserId = () => ({
    messaging_product: 'whatsapp',
    contacts: [{ input: USER_ID, user_id: USER_ID }],
    messages: [{ id: WAMID }],
  });

  it('writes one placeholder shaped like a user id, in input and in user_id alike', () => {
    const out = scrub(sentToUserId());

    expect(out.contacts).toEqual([{ input: 'US.scrubbed1', user_id: 'US.scrubbed1' }]);
    expect(JSON.stringify(out)).not.toContain(USER_ID);
    expect(BusinessScopedUserIdSchema.safeParse(PLACEHOLDERS.userId(1)).success).toBe(true);
    expect(BusinessScopedUserIdSchema.safeParse(PLACEHOLDERS.parentUserId(1)).success).toBe(true);
    expect(RecipientSchema.safeParse(PLACEHOLDERS.userId(1)).success).toBe(false);
  });

  it('does not take a user id in input for a phone number', () => {
    const out = scrub({
      first: { contacts: [{ input: USER_ID, user_id: USER_ID }] },
      second: { contacts: [{ input: RECIPIENT, wa_id: RECIPIENT.slice(1) }] },
    });

    expect(out.first.contacts[0]).toEqual({ input: 'US.scrubbed1', user_id: 'US.scrubbed1' });
    // The digits of the user id would otherwise have taken the first phone placeholder.
    expect(out.second.contacts[0]).toEqual({ input: '+15550001111', wa_id: '15550001111' });
  });

  it('numbers different user ids by first appearance and keeps each one consistent', () => {
    const out = scrub({
      contacts: [
        { input: USER_ID, user_id: USER_ID },
        { input: OTHER_USER_ID, user_id: OTHER_USER_ID },
      ],
      again: { user_id: USER_ID },
    });

    expect(out.contacts).toEqual([
      { input: 'US.scrubbed1', user_id: 'US.scrubbed1' },
      { input: 'US.scrubbed2', user_id: 'US.scrubbed2' },
    ]);
    expect(out.again.user_id).toBe('US.scrubbed1');
  });

  it('keeps a parent user id apart, with its ENT segment, in parent_user_id, user_id and input', () => {
    const out = scrub({
      a: { user_id: USER_ID, parent_user_id: PARENT_USER_ID },
      b: { input: PARENT_USER_ID, user_id: PARENT_USER_ID },
    });

    expect(out.a).toEqual({ user_id: 'US.scrubbed1', parent_user_id: 'US.ENT.scrubbed1' });
    expect(out.b).toEqual({ input: 'US.ENT.scrubbed1', user_id: 'US.ENT.scrubbed1' });
  });

  it('replaces a user id inside another string, such as an error message', () => {
    const out = scrub({
      ...sentToUserId(),
      note: `(#131062) ${USER_ID} cannot receive this template`,
    });

    expect(out.note).toBe('(#131062) US.scrubbed1 cannot receive this template');
  });

  it('replaces the recipient user id given as a secret, though no field names it', () => {
    const out = scrub(
      { error: { message: `(#131062) ${USER_ID} is not supported`, code: 131062 } },
      { toUserId: USER_ID },
    );

    expect(out.error.message).toBe('(#131062) US.scrubbed1 is not supported');
  });

  it('leaves a response to a phone number as it was', () => {
    const out = scrub({ contacts: [{ input: RECIPIENT, wa_id: RECIPIENT.slice(1) }] });
    expect(out.contacts).toEqual([{ input: '+15550001111', wa_id: '15550001111' }]);
  });

  it('gives the same output when it scrubs its own output', () => {
    const recorded = {
      messaging_product: 'whatsapp',
      contacts: [
        { input: RECIPIENT, wa_id: RECIPIENT.slice(1) },
        { input: USER_ID, user_id: USER_ID },
      ],
      messages: [{ id: WAMID }],
    };
    const once = scrub(recorded);

    expect(once.contacts).toEqual([
      { input: '+15550001111', wa_id: '15550001111' },
      { input: 'US.scrubbed1', user_id: 'US.scrubbed1' },
    ]);
    expect(scrub(once)).toEqual(once);
  });
});
