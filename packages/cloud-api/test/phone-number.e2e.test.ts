import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuthError,
  CloudApiClient,
  PermanentError,
  RateLimitError,
  ValidationError,
} from '../src/index.js';
import { LIMITS } from '../src/schemas/limits.js';
import type { UpdateBusinessProfileInput } from '../src/schemas/phone-number.js';
import { type FakeGraphApi, startFakeGraphApi } from '../src/testing/index.js';
import { FAKE_DEFAULTS } from '../src/testing/state.js';

/** Input the types would refuse, to prove the runtime check does too. */
const unchecked = (input: Record<string, unknown>) => input as UpdateBusinessProfileInput;

// End to end over real HTTP against the fake Graph API.
describe('phone number and business profile end to end', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startFakeGraphApi();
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

  function rawCall(path: string, init: RequestInit = {}) {
    return fetch(`${graph.baseUrl}/v25.0${path}`, {
      ...init,
      headers: { authorization: `Bearer ${graph.accessToken}`, ...init.headers },
    });
  }

  function postProfile(body: unknown) {
    return rawCall(`/${graph.phoneNumberId}/whatsapp_business_profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  describe('phoneNumber.get', () => {
    it('reads the number the fake holds, with the fields it asked for', async () => {
      const info = await wa.phoneNumber.get();

      expect(info).toEqual({
        id: graph.phoneNumberId,
        display_phone_number: FAKE_DEFAULTS.displayPhoneNumber,
        verified_name: FAKE_DEFAULTS.verifiedName,
        quality_rating: 'GREEN',
        throughput: { level: 'STANDARD' },
        whatsapp_business_manager_messaging_limit: 'TIER_250',
      });
      expect(graph.requests).toHaveLength(1);
      expect(graph.requests[0]).toMatchObject({
        method: 'GET',
        path: `/v25.0/${graph.phoneNumberId}`,
        query: {
          fields:
            'display_phone_number,verified_name,quality_rating,throughput,whatsapp_business_manager_messaging_limit',
        },
      });
    });

    it('answers only the requested fields, and the id', async () => {
      const info = await wa.phoneNumber.get({ fields: ['verified_name'] });
      expect(info).toEqual({ id: graph.phoneNumberId, verified_name: FAKE_DEFAULTS.verifiedName });
    });

    it('answers a documented field the number does not hold by leaving it out', async () => {
      const info = await wa.phoneNumber.get({ fields: ['status', 'quality_rating'] });
      expect(info).toEqual({ id: graph.phoneNumberId, quality_rating: 'GREEN' });
    });

    it('can read the code verification status', async () => {
      const info = await wa.phoneNumber.get({ fields: ['code_verification_status'] });
      expect(info.code_verification_status).toBe('NOT_VERIFIED');
    });

    it('answers a request with no fields with the four fields Meta returns by default', async () => {
      const response = await rawCall(`/${graph.phoneNumberId}`);
      expect(response.status).toBe(200);
      expect(Object.keys((await response.json()) as object)).toEqual([
        'id',
        'display_phone_number',
        'verified_name',
        'quality_rating',
      ]);
    });

    it('fails the whole read when one field is not a field of a phone number', async () => {
      const error = await wa.phoneNumber
        .get({ fields: ['verified_name', 'messaging_limit_tier'] })
        .catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error).toMatchObject({ code: 100 });
      expect(error.details).toContain('messaging_limit_tier');
      expect(graph.requests).toHaveLength(1);
    });

    it('gives the same answer every time it is read', async () => {
      const first = await wa.phoneNumber.get();
      const second = await wa.phoneNumber.get();
      expect(second).toEqual(first);
    });

    it('retries through a throughput limit and reads once', async () => {
      graph.failNext({ kind: 'meta-error', status: 400, code: 130429 });
      const info = await wa.phoneNumber.get();
      expect(info.id).toBe(graph.phoneNumberId);
      expect(graph.requests).toHaveLength(2);
    });

    it('surfaces a persistent rate limit after the retry budget', async () => {
      for (let i = 0; i < 3; i++) graph.failNext({ kind: 'meta-error', status: 400, code: 131056 });
      await expect(wa.phoneNumber.get()).rejects.toBeInstanceOf(RateLimitError);
      expect(graph.requests).toHaveLength(3);
    });

    it('maps a bad token to AuthError (190)', async () => {
      const bad = new CloudApiClient({
        accessToken: 'wrong',
        phoneNumberId: graph.phoneNumberId,
        baseUrl: graph.baseUrl,
      });
      const error = await bad.phoneNumber.get().catch((e) => e);
      expect(error).toBeInstanceOf(AuthError);
      expect(error.code).toBe(190);
    });

    it('maps a wrong phone-number id to 100/33', async () => {
      const wrongId = new CloudApiClient({
        accessToken: graph.accessToken,
        phoneNumberId: '999',
        baseUrl: graph.baseUrl,
      });
      const error = await wrongId.phoneNumber.get().catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error).toMatchObject({ code: 100, subcode: 33 });
    });

    it('rejects an empty field list before the network', async () => {
      await expect(wa.phoneNumber.get({ fields: [] })).rejects.toBeInstanceOf(ValidationError);
      expect(graph.requests).toEqual([]);
    });
  });

  describe('businessProfile.get', () => {
    it('reads the profile the fake holds', async () => {
      const profile = await wa.businessProfile.get();

      expect(profile).toEqual({
        messaging_product: 'whatsapp',
        about: 'Myna test number',
        vertical: 'OTHER',
      });
      expect(graph.requests).toHaveLength(1);
      expect(graph.requests[0]).toMatchObject({
        method: 'GET',
        path: `/v25.0/${graph.phoneNumberId}/whatsapp_business_profile`,
        query: { fields: 'about,address,description,email,profile_picture_url,websites,vertical' },
      });
    });

    it("answers Meta's data list with one entry", async () => {
      const response = await rawCall(`/${graph.phoneNumberId}/whatsapp_business_profile`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: [{ messaging_product: 'whatsapp', about: 'Myna test number', vertical: 'OTHER' }],
      });
    });

    it('answers only the requested fields, and messaging_product', async () => {
      const profile = await wa.businessProfile.get({ fields: ['vertical'] });
      expect(profile).toEqual({ messaging_product: 'whatsapp', vertical: 'OTHER' });
    });

    it('leaves out a field the profile has not set', async () => {
      const profile = await wa.businessProfile.get({ fields: ['email', 'websites'] });
      expect(profile).toEqual({ messaging_product: 'whatsapp' });
    });

    it('fails the whole read when one field is not a field of a profile', async () => {
      const error = await wa.businessProfile.get({ fields: ['about', 'nickname'] }).catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error).toMatchObject({ code: 100 });
      expect(error.details).toContain('nickname');
    });

    it('retries through a throughput limit and reads once', async () => {
      graph.failNext({ kind: 'meta-error', status: 400, code: 130429 });
      const profile = await wa.businessProfile.get();
      expect(profile.about).toBe('Myna test number');
      expect(graph.requests).toHaveLength(2);
    });

    it('maps a wrong phone-number id to 100/33', async () => {
      const wrongId = new CloudApiClient({
        accessToken: graph.accessToken,
        phoneNumberId: '999',
        baseUrl: graph.baseUrl,
      });
      const error = await wrongId.businessProfile.get().catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error).toMatchObject({ code: 100, subcode: 33 });
    });

    it('maps a bad token to AuthError (190)', async () => {
      const bad = new CloudApiClient({
        accessToken: 'wrong',
        phoneNumberId: graph.phoneNumberId,
        baseUrl: graph.baseUrl,
      });
      await expect(bad.businessProfile.get()).rejects.toBeInstanceOf(AuthError);
    });

    it('rejects an empty field list before the network', async () => {
      await expect(wa.businessProfile.get({ fields: [] })).rejects.toBeInstanceOf(ValidationError);
      expect(graph.requests).toEqual([]);
    });
  });

  describe('businessProfile.update', () => {
    it('changes the fields given and keeps the rest', async () => {
      await wa.businessProfile.update({ about: 'Open every day' });

      expect(graph.requests).toHaveLength(1);
      expect(graph.requests[0]).toMatchObject({
        method: 'POST',
        path: `/v25.0/${graph.phoneNumberId}/whatsapp_business_profile`,
        body: { messaging_product: 'whatsapp', about: 'Open every day' },
      });
      expect(await wa.businessProfile.get()).toEqual({
        messaging_product: 'whatsapp',
        about: 'Open every day',
        vertical: 'OTHER',
      });
    });

    it('sends only the fields given', async () => {
      await wa.businessProfile.update({ email: 'hello@example.com' });
      expect(graph.requests[0]?.body).toEqual({
        messaging_product: 'whatsapp',
        email: 'hello@example.com',
      });
    });

    it('stores every text field and reads them back', async () => {
      await wa.businessProfile.update({
        about: 'About',
        address: '1 Example Way, Sampletown',
        description: 'A description',
        email: 'hello@example.com',
        vertical: 'RETAIL',
        websites: ['https://example.com', 'http://example.org'],
      });

      expect(await wa.businessProfile.get()).toEqual({
        messaging_product: 'whatsapp',
        about: 'About',
        address: '1 Example Way, Sampletown',
        description: 'A description',
        email: 'hello@example.com',
        vertical: 'RETAIL',
        websites: ['https://example.com', 'http://example.org'],
      });
    });

    it('replaces a list of websites instead of adding to it', async () => {
      await wa.businessProfile.update({ websites: ['https://example.com', 'https://example.org'] });
      await wa.businessProfile.update({ websites: ['https://example.net'] });
      expect((await wa.businessProfile.get()).websites).toEqual(['https://example.net']);
    });

    it('stores an empty vertical', async () => {
      await wa.businessProfile.update({ vertical: '' });
      expect((await wa.businessProfile.get()).vertical).toBe('');
    });

    it('stores a field it does not model', async () => {
      await wa.businessProfile.update({ about: 'Hi', added_by_meta_later: 'x' });
      expect(graph.requests[0]?.body).toMatchObject({ added_by_meta_later: 'x' });
      expect((await wa.businessProfile.get()).about).toBe('Hi');
    });

    it('returns to the original profile after a reset', async () => {
      await wa.businessProfile.update({ about: 'Changed', description: 'Changed' });
      graph.reset();
      expect(await wa.businessProfile.get({ fields: ['about', 'description'] })).toEqual({
        messaging_product: 'whatsapp',
        about: 'Myna test number',
      });
    });

    it('leaves the same profile when the same update is sent twice', async () => {
      await wa.businessProfile.update({ about: 'Same', vertical: 'AUTO' });
      const once = await wa.businessProfile.get();
      await wa.businessProfile.update({ about: 'Same', vertical: 'AUTO' });
      expect(await wa.businessProfile.get()).toEqual(once);
    });

    it('retries through a throughput limit and applies the update once', async () => {
      graph.failNext({ kind: 'meta-error', status: 400, code: 130429 });
      await wa.businessProfile.update({ about: 'After retry' });
      expect(graph.requests).toHaveLength(2);
      expect((await wa.businessProfile.get()).about).toBe('After retry');
    });

    it("surfaces Meta's rejection of a value as PermanentError with the detail", async () => {
      graph.failNext({
        kind: 'meta-error',
        status: 400,
        code: 100,
        details: 'The parameter about is invalid.',
      });
      const error = await wa.businessProfile.update({ about: 'Hi' }).catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error.details).toBe('The parameter about is invalid.');
      expect(graph.requests).toHaveLength(1);
    });

    it('maps a wrong phone-number id to 100/33 and changes nothing', async () => {
      const wrongId = new CloudApiClient({
        accessToken: graph.accessToken,
        phoneNumberId: '999',
        baseUrl: graph.baseUrl,
      });
      const error = await wrongId.businessProfile.update({ about: 'Nope' }).catch((e) => e);
      expect(error).toBeInstanceOf(PermanentError);
      expect(error).toMatchObject({ code: 100, subcode: 33 });
      expect((await wa.businessProfile.get()).about).toBe('Myna test number');
    });

    it('maps a bad token to AuthError (190)', async () => {
      const bad = new CloudApiClient({
        accessToken: 'wrong',
        phoneNumberId: graph.phoneNumberId,
        baseUrl: graph.baseUrl,
      });
      await expect(bad.businessProfile.update({ about: 'Nope' })).rejects.toBeInstanceOf(AuthError);
    });

    it.each([
      ['an empty update', {}],
      ['an empty about text', { about: '' }],
      ['an about text over its cap', { about: 'a'.repeat(LIMITS.profileAbout + 1) }],
      ['an address over its cap', { address: 'a'.repeat(LIMITS.profileAddress + 1) }],
      ['a description over its cap', { description: 'd'.repeat(LIMITS.profileDescription + 1) }],
      ['an email over its cap', { email: `${'e'.repeat(LIMITS.profileEmail)}@example.com` }],
      ['an invalid email', { email: 'not an email' }],
      ['a vertical Meta does not list', { vertical: 'BANANAS' }],
      [
        'more websites than the cap',
        { websites: Array.from({ length: LIMITS.profileWebsites + 1 }, () => 'https://a.example') },
      ],
      [
        'a website over its cap',
        { websites: [`https://example.com/${'x'.repeat(LIMITS.profileWebsite)}`] },
      ],
      ['a website that is not http or https', { websites: ['ftp://example.com'] }],
    ])('rejects %s before the network', async (_label, input) => {
      const error = await wa.businessProfile.update(unchecked(input)).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(graph.requests).toEqual([]);
    });
  });

  describe("the fake's profile route", () => {
    it('refuses a body without messaging_product and changes nothing', async () => {
      const response = await postProfile({ about: 'No product' });
      expect(response.status).toBe(400);
      const { error } = (await response.json()) as { error: Record<string, unknown> };
      expect(error).toMatchObject({ code: 100, error_data: { details: expect.any(String) } });
      expect(JSON.stringify(error)).toContain('messaging_product');
      expect((await wa.businessProfile.get()).about).toBe('Myna test number');
    });

    it('refuses another messaging product', async () => {
      const response = await postProfile({ messaging_product: 'telegram', about: 'Hi' });
      expect(response.status).toBe(400);
    });

    it('refuses a value over a limit, as the client does, and changes nothing', async () => {
      const response = await postProfile({
        messaging_product: 'whatsapp',
        about: 'a'.repeat(LIMITS.profileAbout + 1),
      });
      expect(response.status).toBe(400);
      const { error } = (await response.json()) as { error: { error_data: { details: string } } };
      expect(error.error_data.details).toContain('about');
      expect((await wa.businessProfile.get()).about).toBe('Myna test number');
    });

    it('refuses a body that is not a JSON object', async () => {
      expect((await postProfile('about=Hi')).status).toBe(400);
      expect((await postProfile([])).status).toBe(400);
    });

    it('refuses an update with no fields in it', async () => {
      expect((await postProfile({ messaging_product: 'whatsapp' })).status).toBe(400);
    });

    it('answers a successful update with success: true', async () => {
      const response = await postProfile({ messaging_product: 'whatsapp', about: 'Hi' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
    });
  });
});
