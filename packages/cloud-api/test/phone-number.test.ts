import { describe, expect, it, vi } from 'vitest';
import { CloudApiClient, UnexpectedResponseError, ValidationError } from '../src/index.js';
import { BusinessProfileApi, PhoneNumberApi } from '../src/resources/phone-number.js';
import { LIMITS } from '../src/schemas/limits.js';
import {
  BUSINESS_PROFILE_FIELDS,
  BUSINESS_VERTICALS,
  BusinessProfileResponseSchema,
  BusinessProfileSchema,
  DEFAULT_BUSINESS_PROFILE_FIELDS,
  DEFAULT_PHONE_NUMBER_FIELDS,
  PHONE_NUMBER_FIELDS,
  PhoneNumberInfoSchema,
  type UpdateBusinessProfileInput,
  UpdateBusinessProfileInputSchema,
} from '../src/schemas/phone-number.js';

const PROFILE_PATH = 'https://graph.facebook.com/v25.0/123/whatsapp_business_profile';

/** A client whose `fetch` answers every call with `body`. */
function clientAnswering(body: unknown, status = 200) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  const wa = new CloudApiClient({ accessToken: 't', phoneNumberId: '123', fetch, retry: false });
  const call = () => {
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    return {
      url: new URL(url),
      method: init.method,
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
  };
  return { wa, fetch, call };
}

/** Input the types would refuse, to prove the runtime check does too. */
const unchecked = (input: Record<string, unknown>) => input as UpdateBusinessProfileInput;

const phoneNumberBody = {
  id: '123',
  display_phone_number: '+1 555-000-0000',
  verified_name: 'Myna Test',
  quality_rating: 'GREEN',
  throughput: { level: 'STANDARD' },
  whatsapp_business_manager_messaging_limit: 'TIER_250',
};

describe('the client', () => {
  it('exposes the phone number and profile resources', () => {
    const { wa } = clientAnswering({});
    expect(wa.phoneNumber).toBeInstanceOf(PhoneNumberApi);
    expect(wa.businessProfile).toBeInstanceOf(BusinessProfileApi);
  });
});

describe('phoneNumber.get', () => {
  it('reads the phone-number id with an explicit field list', async () => {
    const { wa, call } = clientAnswering(phoneNumberBody);
    await wa.phoneNumber.get();

    const request = call();
    expect(request.method).toBe('GET');
    expect(request.url.origin + request.url.pathname).toBe('https://graph.facebook.com/v25.0/123');
    expect(request.url.searchParams.get('fields')).toBe(
      'display_phone_number,verified_name,quality_rating,throughput,whatsapp_business_manager_messaging_limit',
    );
    expect(request.body).toBeUndefined();
  });

  it('requests only fields Meta documents, and the current messaging limit field', () => {
    for (const field of DEFAULT_PHONE_NUMBER_FIELDS) {
      expect(PHONE_NUMBER_FIELDS).toContain(field);
    }
    expect(DEFAULT_PHONE_NUMBER_FIELDS).toContain('whatsapp_business_manager_messaging_limit');
    expect(DEFAULT_PHONE_NUMBER_FIELDS).not.toContain('messaging_limit_tier');
    expect(PHONE_NUMBER_FIELDS).not.toContain('messaging_limit_tier');
  });

  it("returns the display number, verified name, quality rating, throughput and limit in Meta's names", async () => {
    const { wa } = clientAnswering(phoneNumberBody);
    expect(await wa.phoneNumber.get()).toEqual(phoneNumberBody);
  });

  it('parses a response that holds nothing but the id', async () => {
    const { wa } = clientAnswering({ id: '123' });
    expect(await wa.phoneNumber.get()).toEqual({ id: '123' });
  });

  it('parses a response with the throughput object but no level', async () => {
    const { wa } = clientAnswering({ id: '123', throughput: {} });
    expect(await wa.phoneNumber.get()).toEqual({ id: '123', throughput: {} });
  });

  it('keeps fields it does not model, at the top level and inside throughput', async () => {
    const body = {
      ...phoneNumberBody,
      throughput: { level: 'HIGH', note: 'extra' },
      messaging_limit_tier: 'TIER_250',
      added_by_meta_later: { a: 1 },
    };
    const { wa } = clientAnswering(body);
    expect(await wa.phoneNumber.get()).toEqual(body);
  });

  it('lets the caller choose the fields', async () => {
    const { wa, call } = clientAnswering({ id: '123', status: 'CONNECTED' });
    const info = await wa.phoneNumber.get({ fields: ['status', 'code_verification_status'] });

    expect(call().url.searchParams.get('fields')).toBe('status,code_verification_status');
    expect(info.status).toBe('CONNECTED');
  });

  it('trims the names the caller gives', async () => {
    const { wa, call } = clientAnswering({ id: '123' });
    await wa.phoneNumber.get({ fields: [' status '] });
    expect(call().url.searchParams.get('fields')).toBe('status');
  });

  it('uses the default fields when the options leave them out', async () => {
    const { wa, call } = clientAnswering(phoneNumberBody);
    await wa.phoneNumber.get({});
    expect(call().url.searchParams.get('fields')).toBe(DEFAULT_PHONE_NUMBER_FIELDS.join(','));
  });

  it.each([
    ['an empty field list', []],
    ['a blank field name', ['status', '  ']],
    ['an empty field name', ['']],
  ])('rejects %s without calling Meta', async (_label, fields) => {
    const { wa, fetch } = clientAnswering(phoneNumberBody);
    const error = await wa.phoneNumber.get({ fields }).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('throws UnexpectedResponseError, with the body, when the id is missing', async () => {
    const body = { display_phone_number: '+1 555-000-0000' };
    const { wa } = clientAnswering(body);
    const error = await wa.phoneNumber.get().catch((e) => e);
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(error.responseBody).toEqual(body);
    expect(error.issues[0].path).toEqual(['id']);
  });

  it('percent-encodes the phone-number id in the path', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'a/b' }), { status: 200 }));
    const wa = new CloudApiClient({ accessToken: 't', phoneNumberId: 'a/b', fetch, retry: false });
    await wa.phoneNumber.get();
    expect(new URL((fetch.mock.calls[0] as unknown as [string])[0]).pathname).toBe('/v25.0/a%2Fb');
  });
});

describe('businessProfile.get', () => {
  const entry = {
    messaging_product: 'whatsapp',
    about: 'Succulent specialists!',
    address: '1 Example Way, Sampletown',
    description: 'We sell succulents.',
    email: 'hello@example.com',
    profile_picture_url: 'https://example.com/picture.jpg',
    websites: ['https://example.com'],
    vertical: 'RETAIL',
  };

  it('reads the profile edge with an explicit field list', async () => {
    const { wa, call } = clientAnswering({ data: [entry] });
    await wa.businessProfile.get();

    const request = call();
    expect(request.method).toBe('GET');
    expect(request.url.origin + request.url.pathname).toBe(PROFILE_PATH);
    expect(request.url.searchParams.get('fields')).toBe(
      'about,address,description,email,profile_picture_url,websites,vertical',
    );
    expect(request.body).toBeUndefined();
  });

  it('requests only fields Meta documents', () => {
    for (const field of DEFAULT_BUSINESS_PROFILE_FIELDS) {
      expect(BUSINESS_PROFILE_FIELDS).toContain(field);
    }
  });

  it("unwraps the profile from Meta's data list", async () => {
    const { wa } = clientAnswering({ data: [entry] });
    expect(await wa.businessProfile.get()).toEqual(entry);
  });

  it('parses a profile that sets only some fields', async () => {
    const { wa } = clientAnswering({ data: [{ messaging_product: 'whatsapp', about: 'Hi' }] });
    expect(await wa.businessProfile.get()).toEqual({ messaging_product: 'whatsapp', about: 'Hi' });
  });

  it('parses an empty entry', async () => {
    const { wa } = clientAnswering({ data: [{}] });
    expect(await wa.businessProfile.get()).toEqual({});
  });

  it('returns a vertical an update could not set', async () => {
    const { wa } = clientAnswering({ data: [{ vertical: 'UNDEFINED' }] });
    expect((await wa.businessProfile.get()).vertical).toBe('UNDEFINED');
  });

  it('keeps fields it does not model', async () => {
    const withExtras = { ...entry, added_by_meta_later: [1, 2] };
    const { wa } = clientAnswering({ data: [withExtras], paging: { cursors: {} } });
    expect(await wa.businessProfile.get()).toEqual(withExtras);
  });

  it('lets the caller choose the fields', async () => {
    const { wa, call } = clientAnswering({
      data: [{ messaging_product: 'whatsapp', about: 'Hi' }],
    });
    await wa.businessProfile.get({ fields: ['about', 'vertical'] });
    expect(call().url.searchParams.get('fields')).toBe('about,vertical');
  });

  it.each([
    ['an empty field list', []],
    ['a blank field name', ['about', '']],
  ])('rejects %s without calling Meta', async (_label, fields) => {
    const { wa, fetch } = clientAnswering({ data: [entry] });
    const error = await wa.businessProfile.get({ fields }).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('throws UnexpectedResponseError, with the body, when the data list is empty', async () => {
    const { wa } = clientAnswering({ data: [] });
    const error = await wa.businessProfile.get().catch((e) => e);
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(error.responseBody).toEqual({ data: [] });
  });

  it('throws UnexpectedResponseError when the body has no data list', async () => {
    const { wa } = clientAnswering({ about: 'Hi' });
    await expect(wa.businessProfile.get()).rejects.toBeInstanceOf(UnexpectedResponseError);
  });
});

describe('businessProfile.update', () => {
  it('posts messaging_product and only the fields given', async () => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({ about: 'New about text' });

    const request = call();
    expect(request.method).toBe('POST');
    expect(request.url.origin + request.url.pathname).toBe(PROFILE_PATH);
    expect(request.url.search).toBe('');
    expect(request.body).toEqual({ messaging_product: 'whatsapp', about: 'New about text' });
  });

  it('sends every text field in the wire format', async () => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({
      about: 'About',
      address: '1 Example Way, Sampletown',
      description: 'A description',
      email: 'hello@example.com',
      vertical: 'RETAIL',
      websites: ['https://example.com', 'http://example.org/shop'],
    });
    expect(call().body).toEqual({
      messaging_product: 'whatsapp',
      about: 'About',
      address: '1 Example Way, Sampletown',
      description: 'A description',
      email: 'hello@example.com',
      vertical: 'RETAIL',
      websites: ['https://example.com', 'http://example.org/shop'],
    });
  });

  it('leaves out a field given as undefined', async () => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({ about: 'Hi', address: undefined });
    expect(call().body).toEqual({ messaging_product: 'whatsapp', about: 'Hi' });
  });

  it('resolves to nothing when Meta answers success', async () => {
    const { wa } = clientAnswering({ success: true });
    await expect(wa.businessProfile.update({ about: 'Hi' })).resolves.toBeUndefined();
  });

  it('passes fields it does not model through to Meta', async () => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({ profile_picture_handle: '4::handle' });
    expect(call().body).toEqual({
      messaging_product: 'whatsapp',
      profile_picture_handle: '4::handle',
    });
  });

  it('always sends messaging_product as whatsapp', async () => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({ about: 'Hi', messaging_product: 'other' });
    expect(call().body).toEqual({ messaging_product: 'whatsapp', about: 'Hi' });
  });

  it('accepts every value at its cap', async () => {
    const { wa, fetch } = clientAnswering({ success: true });
    const website = `https://example.com/${'x'.repeat(LIMITS.profileWebsite - 'https://example.com/'.length)}`;
    const domain = '@example.com';
    await wa.businessProfile.update({
      about: 'a'.repeat(LIMITS.profileAbout),
      address: 'a'.repeat(LIMITS.profileAddress),
      description: 'd'.repeat(LIMITS.profileDescription),
      email: `${'e'.repeat(LIMITS.profileEmail - domain.length)}${domain}`,
      websites: [website, website],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(website).toHaveLength(LIMITS.profileWebsite);
  });

  it('accepts a one-character about text and an empty address', async () => {
    const { wa, fetch } = clientAnswering({ success: true });
    await wa.businessProfile.update({ about: 'a', address: '' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(BUSINESS_VERTICALS)('accepts the vertical %s', async (vertical) => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({ vertical });
    expect(call().body).toEqual({ messaging_product: 'whatsapp', vertical });
  });

  it('accepts an empty vertical', async () => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({ vertical: '' });
    expect(call().body).toEqual({ messaging_product: 'whatsapp', vertical: '' });
  });

  it('sends a website without the whitespace around it', async () => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({ websites: [' https://example.com '] });
    expect(call().body).toEqual({
      messaging_product: 'whatsapp',
      websites: ['https://example.com'],
    });
  });

  it('accepts an empty websites list', async () => {
    const { wa, call } = clientAnswering({ success: true });
    await wa.businessProfile.update({ websites: [] });
    expect(call().body).toEqual({ messaging_product: 'whatsapp', websites: [] });
  });

  it.each([
    ['an empty about text', { about: '' }],
    ['an about text over its cap', { about: 'a'.repeat(LIMITS.profileAbout + 1) }],
    ['an address over its cap', { address: 'a'.repeat(LIMITS.profileAddress + 1) }],
    ['a description over its cap', { description: 'd'.repeat(LIMITS.profileDescription + 1) }],
    ['an email over its cap', { email: `${'e'.repeat(LIMITS.profileEmail)}@example.com` }],
    ['an email without an at sign', { email: 'hello.example.com' }],
    ['an empty email', { email: '' }],
    ['a vertical Meta does not list', { vertical: 'BANANAS' }],
    ['a lower-case vertical', { vertical: 'retail' }],
    ['a vertical Meta reports but does not accept', { vertical: 'UNDEFINED' }],
    [
      'more websites than the cap',
      { websites: Array.from({ length: LIMITS.profileWebsites + 1 }, () => 'https://example.com') },
    ],
    [
      'a website over its cap',
      { websites: [`https://example.com/${'x'.repeat(LIMITS.profileWebsite)}`] },
    ],
    ['a website without a scheme', { websites: ['example.com'] }],
    ['an ftp website', { websites: ['ftp://example.com'] }],
    ['a javascript website', { websites: ['javascript:alert(1)'] }],
    ['a website with a space in it', { websites: ['https://example .com'] }],
    ['an about text of the wrong type', { about: 42 }],
    ['websites that are not a list', { websites: 'https://example.com' }],
    ['no fields at all', {}],
    ['only fields given as undefined', { about: undefined }],
  ])('rejects %s without calling Meta', async (_label, input) => {
    const { wa, fetch } = clientAnswering({ success: true });
    const error = await wa.businessProfile.update(unchecked(input)).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not send the valid fields when another one is invalid', async () => {
    const { wa, fetch } = clientAnswering({ success: true });
    await expect(
      wa.businessProfile.update({ about: 'Fine', address: 'a'.repeat(LIMITS.profileAddress + 1) }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports which field failed', async () => {
    const { wa } = clientAnswering({ success: true });
    const about = await wa.businessProfile.update({ about: '' }).catch((e) => e);
    expect(about.issues[0].path).toEqual(['about']);

    const website = await wa.businessProfile
      .update({ websites: ['https://example.com', 'nope'] })
      .catch((e) => e);
    expect(website.issues[0].path).toEqual(['websites', 1]);
  });

  it('says that an update with no fields has nothing to change', async () => {
    const { wa } = clientAnswering({ success: true });
    const error = await wa.businessProfile.update({}).catch((e) => e);
    expect(error.issues[0].message).toMatch(/at least one field/);
  });

  it('throws UnexpectedResponseError when Meta answers success: false', async () => {
    const { wa } = clientAnswering({ success: false });
    const error = await wa.businessProfile.update({ about: 'Hi' }).catch((e) => e);
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect(error.responseBody).toEqual({ success: false });
  });

  it('throws UnexpectedResponseError when the answer is not a success body', async () => {
    const { wa } = clientAnswering({ id: '123' });
    await expect(wa.businessProfile.update({ about: 'Hi' })).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    );
  });
});

describe('phone number and profile schemas', () => {
  it('require only the id of a phone number', () => {
    expect(PhoneNumberInfoSchema.safeParse({ id: '1' }).success).toBe(true);
    expect(PhoneNumberInfoSchema.safeParse({}).success).toBe(false);
    expect(PhoneNumberInfoSchema.safeParse({ id: '' }).success).toBe(false);
  });

  it('require nothing of a profile', () => {
    expect(BusinessProfileSchema.safeParse({}).success).toBe(true);
    expect(BusinessProfileSchema.safeParse({ messaging_product: 'telegram' }).success).toBe(false);
  });

  it('read a data list of profiles', () => {
    expect(BusinessProfileResponseSchema.safeParse({ data: [{}] }).success).toBe(true);
    expect(BusinessProfileResponseSchema.safeParse({ data: [] }).success).toBe(false);
  });

  it('check an update input against Meta limits', () => {
    expect(UpdateBusinessProfileInputSchema.safeParse({ about: 'Hi' }).success).toBe(true);
    expect(UpdateBusinessProfileInputSchema.safeParse({ about: '' }).success).toBe(false);
  });
});
