import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  compileRoutes,
  type FakeFailure,
  matchRoute,
  type QueuedFailure,
  type RecordedRequest,
  takeFailure,
} from '../src/testing/fake-graph-api.js';
import {
  createFakeState,
  FAKE_DEFAULTS,
  type FakeRoute,
  type FakeStateConfig,
  type FakeStoredTemplate,
  normalisePhone,
  parseBody,
  withTemplateFlags,
  zodDetails,
} from '../src/testing/state.js';

function template(id: string, name = `template_${id}`): FakeStoredTemplate {
  return { id, name, language: 'en_US', status: 'APPROVED', category: 'UTILITY', components: [] };
}

/** The boolean flags Meta returns on every template, as the fake fills them in. */
function withFlags(t: FakeStoredTemplate): FakeStoredTemplate {
  return { ...t, disable_ios_autofill: false, is_primary_device_delivery_only: false };
}

function config(overrides: Partial<FakeStateConfig> = {}): FakeStateConfig {
  return {
    baseUrl: 'http://127.0.0.1:1',
    accessToken: FAKE_DEFAULTS.accessToken,
    phoneNumberId: FAKE_DEFAULTS.phoneNumberId,
    businessAccountId: FAKE_DEFAULTS.businessAccountId,
    allowedRecipients: undefined,
    templates: [],
    phoneNumber: {},
    businessProfile: {},
    templatePageSize: FAKE_DEFAULTS.templatePageSize,
    strictTemplates: false,
    ...overrides,
  };
}

const noop = () => {};
const route = (method: FakeRoute['method'], path: string, unversioned?: boolean): FakeRoute => ({
  method,
  path,
  handler: noop,
  ...(unversioned === undefined ? {} : { unversioned }),
});

describe('matchRoute', () => {
  const { state } = createFakeState(config({ templates: [template('400000000000009')] }));
  state.media.set('300000000000001', {
    id: '300000000000001',
    phoneNumberId: state.phoneNumberId,
    mimeType: 'image/png',
    bytes: new Uint8Array(),
    sha256: '',
    filename: undefined,
    uploadedAt: new Date(),
  });
  const phoneRoute = route('GET', '/:phoneNumberId');
  const mediaRoute = route('GET', '/:mediaId');
  const templateRoute = route('GET', '/:templateId');
  const sendRoute = route('POST', '/:phoneNumberId/messages');
  const listRoute = route('GET', '/:businessAccountId/message_templates');
  const anyRoute = route('DELETE', '/:anything/things');
  const downloadRoute = route('GET', '/download/:token', true);
  const routes = compileRoutes([
    phoneRoute,
    mediaRoute,
    templateRoute,
    sendRoute,
    listRoute,
    anyRoute,
    downloadRoute,
  ]);
  const match = (method: string, path: string) => matchRoute(routes, method, path, state);

  it('sends /{id} to the resource that holds the id', () => {
    expect(match('GET', '/v25.0/100000000000001')?.route).toBe(phoneRoute);
    expect(match('GET', '/v25.0/300000000000001')?.route).toBe(mediaRoute);
    expect(match('GET', '/v25.0/400000000000009')?.route).toBe(templateRoute);
    expect(match('GET', '/v25.0/123')).toBeUndefined();
  });

  it('captures parameters, URI-decoded', () => {
    expect(match('POST', '/v25.0/100000000000001/messages')).toEqual({
      route: sendRoute,
      params: { phoneNumberId: '100000000000001' },
    });
    expect(match('DELETE', '/v24.0/a%20b/things')?.params).toEqual({ anything: 'a b' });
  });

  it('matches an object parameter only for the id the fake owns', () => {
    expect(match('GET', '/v25.0/200000000000001/message_templates')?.route).toBe(listRoute);
    expect(match('GET', '/v25.0/100000000000001/message_templates')).toBeUndefined();
    expect(match('POST', '/v25.0/999/messages')).toBeUndefined();
  });

  it('requires the method to match', () => {
    expect(match('DELETE', '/v25.0/100000000000001/messages')).toBeUndefined();
  });

  it('keeps versioned and unversioned routes apart', () => {
    expect(match('GET', '/download/abc')?.route).toBe(downloadRoute);
    expect(match('GET', '/v25.0/download/abc')).toBeUndefined();
    expect(match('GET', '/100000000000001')).toBeUndefined();
  });

  it('ignores a trailing slash and rejects a malformed escape', () => {
    expect(match('GET', '/v25.0/100000000000001/')?.route).toBe(phoneRoute);
    expect(match('DELETE', '/v25.0/%E0%A4%A/things')).toBeUndefined();
  });
});

describe('compileRoutes', () => {
  it('refuses two routes that would claim the same requests', () => {
    expect(() => compileRoutes([route('GET', '/:a/edge'), route('GET', '/:b/edge')])).toThrow(
      'Two fake routes claim GET /:b/edge',
    );
    expect(() => compileRoutes([route('GET', '/:mediaId'), route('GET', '/:mediaId/')])).toThrow();
  });

  it('allows routes that differ by object parameter, method or version', () => {
    expect(() =>
      compileRoutes([
        route('GET', '/:mediaId'),
        route('GET', '/:templateId'),
        route('DELETE', '/:mediaId'),
        route('GET', '/:x/y'),
        route('GET', '/:x/y', true),
      ]),
    ).not.toThrow();
  });
});

describe('withTemplateFlags', () => {
  it('fills in the two boolean flags as false and keeps every other field', () => {
    const given = { ...template('400000000000001'), quality_score: { score: 'RED' } };
    expect(withTemplateFlags(given)).toEqual({
      ...given,
      disable_ios_autofill: false,
      is_primary_device_delivery_only: false,
    });
    expect(given).not.toHaveProperty('disable_ios_autofill');
  });

  it('keeps a flag the template already carries', () => {
    const flagged = { ...template('400000000000001'), disable_ios_autofill: true };
    expect(withTemplateFlags(flagged)).toMatchObject({
      disable_ios_autofill: true,
      is_primary_device_delivery_only: false,
    });
  });
});

describe('createFakeState', () => {
  it('hands out new ids from the fake id bases, skipping ids in use', () => {
    const { state } = createFakeState(config({ templates: [template('400000000000001')] }));
    expect(state.newObjectId('media')).toBe('300000000000001');
    expect(state.newObjectId('media')).toBe('300000000000002');
    expect(state.newObjectId('template')).toBe('400000000000002');
  });

  it('copies the template seed, so later changes to it do not reach the fake', () => {
    const seed = [template('400000000000001')];
    const { state } = createFakeState(config({ templates: seed }));
    (seed[0] as FakeStoredTemplate).name = 'changed';
    expect(state.templates[0]?.name).toBe('template_400000000000001');
  });

  it('starts with phone number and business profile records in Meta field names', () => {
    const { state } = createFakeState(config());
    expect(state.phoneNumber).toMatchObject({
      id: FAKE_DEFAULTS.phoneNumberId,
      display_phone_number: FAKE_DEFAULTS.displayPhoneNumber,
      verified_name: FAKE_DEFAULTS.verifiedName,
    });
    expect(state.businessProfile).toMatchObject({ messaging_product: 'whatsapp' });
  });

  it('merges phone number and business profile seeds over the defaults', () => {
    const { state } = createFakeState(
      config({
        phoneNumber: { quality_rating: 'YELLOW', status: 'CONNECTED' },
        businessProfile: { about: 'Seeded', profile_picture_url: 'https://example.com/p.jpg' },
      }),
    );
    expect(state.phoneNumber).toMatchObject({
      id: FAKE_DEFAULTS.phoneNumberId,
      verified_name: FAKE_DEFAULTS.verifiedName,
      quality_rating: 'YELLOW',
      status: 'CONNECTED',
    });
    expect(state.businessProfile).toEqual({
      messaging_product: 'whatsapp',
      about: 'Seeded',
      vertical: 'OTHER',
      profile_picture_url: 'https://example.com/p.jpg',
    });
  });

  it('keeps the phone number id even when the seed names another', () => {
    const { state } = createFakeState(config({ phoneNumber: { id: '999' } }));
    expect(state.phoneNumber.id).toBe(FAKE_DEFAULTS.phoneNumberId);
  });

  it('copies the phone number and profile seeds, so later changes to them do not reach the fake', () => {
    const seed = { websites: ['https://example.com'] };
    const { state, reset } = createFakeState(config({ businessProfile: seed }));
    seed.websites.push('https://example.org');
    expect(state.businessProfile.websites).toEqual(['https://example.com']);

    (state.businessProfile.websites as string[]).push('https://changed.example');
    reset();
    expect(state.businessProfile.websites).toEqual(['https://example.com']);
  });

  it('reset empties every store and restores seeds, defaults and id counters', () => {
    const { state, reset } = createFakeState(
      config({
        templates: [template('400000000000005')],
        phoneNumber: { quality_rating: 'RED' },
        businessProfile: { about: 'Seeded' },
      }),
    );
    state.accepted.push({ id: 'w', phoneNumberId: '1', payload: {}, acceptedAt: new Date() });
    state.readReceipts.push({ id: 'w', phoneNumberId: '1', payload: {}, acceptedAt: new Date() });
    state.media.set(state.newObjectId('media'), {} as never);
    state.templates.splice(0, 1, template('400000000000006'));
    state.phoneNumber = { id: 'changed' };
    state.businessProfile = { about: 'changed' };

    reset();

    expect(state.accepted).toEqual([]);
    expect(state.readReceipts).toEqual([]);
    expect(state.media.size).toBe(0);
    expect(state.templates).toEqual([withFlags(template('400000000000005'))]);
    expect(state.phoneNumber).toMatchObject({
      id: FAKE_DEFAULTS.phoneNumberId,
      quality_rating: 'RED',
    });
    expect(state.businessProfile).toMatchObject({ about: 'Seeded', vertical: 'OTHER' });
    expect(state.newObjectId('media')).toBe('300000000000001');
  });
});

describe('parseBody', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('reads an empty body as undefined, JSON as its value and anything else as text', async () => {
    expect(await parseBody(new Uint8Array(), 'application/json')).toBeUndefined();
    expect(await parseBody(bytes('{"a":1}'), 'application/json')).toEqual({ a: 1 });
    expect(await parseBody(bytes('{"a":1}'), undefined)).toEqual({ a: 1 });
    expect(await parseBody(bytes('plain'), 'text/plain')).toBe('plain');
  });

  it('reads a multipart body as FormData, file bytes intact', async () => {
    const form = new FormData();
    form.set('type', 'image/png');
    form.set('file', new Blob([new Uint8Array([0, 255, 7])], { type: 'image/png' }), 'a.png');
    const request = new Request('http://fake.local/', { method: 'POST', body: form });
    const raw = new Uint8Array(await request.arrayBuffer());

    const parsed = await parseBody(raw, request.headers.get('content-type') ?? undefined);
    expect(parsed).toBeInstanceOf(FormData);
    const file = (parsed as FormData).get('file') as File;
    expect((parsed as FormData).get('type')).toBe('image/png');
    expect(file.name).toBe('a.png');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([0, 255, 7]));
  });

  it('keeps a malformed multipart body as text', async () => {
    expect(await parseBody(bytes('oops'), 'multipart/form-data; boundary=x')).toBe('oops');
  });
});

describe('fake helpers', () => {
  it('normalisePhone trims and drops a leading plus', () => {
    expect(normalisePhone(' +15550001111 ')).toBe('15550001111');
    expect(normalisePhone('15550001111')).toBe('15550001111');
  });

  it("zodDetails names the first bad field the way Meta's details do", () => {
    const result = z.object({ text: z.object({ body: z.string() }) }).safeParse({ text: {} });
    expect(result.success).toBe(false);
    if (!result.success) expect(zodDetails(result.error)).toMatch(/^text\.body: /);
  });
});

describe('takeFailure', () => {
  const drop: FakeFailure = { kind: 'drop-connection' };
  const gateway: FakeFailure = { kind: 'gateway-error', status: 502 };
  const request = (to: string): RecordedRequest => ({
    method: 'POST',
    path: '/v25.0/1/messages',
    query: {},
    headers: {},
    body: { to },
  });
  const to = (value: string) => (r: RecordedRequest) => (r.body as { to?: string }).to === value;

  it('gives an untargeted failure to the next request and removes it', () => {
    const queue: QueuedFailure[] = [{ failure: drop, when: undefined, remaining: 1 }];
    expect(takeFailure(queue, request('1'))).toBe(drop);
    expect(queue).toEqual([]);
    expect(takeFailure(queue, request('1'))).toBeUndefined();
  });

  it('lets a request pass a failure aimed elsewhere and take the next one that applies', () => {
    const queue: QueuedFailure[] = [
      { failure: drop, when: to('2'), remaining: 1 },
      { failure: gateway, when: undefined, remaining: 1 },
    ];
    expect(takeFailure(queue, request('1'))).toBe(gateway);
    expect(takeFailure(queue, request('1'))).toBeUndefined();
    expect(queue).toHaveLength(1);
    expect(takeFailure(queue, request('2'))).toBe(drop);
    expect(queue).toEqual([]);
  });

  it('uses a repeated failure once per matching request until it runs out', () => {
    const queue: QueuedFailure[] = [{ failure: drop, when: to('2'), remaining: 2 }];
    expect(takeFailure(queue, request('2'))).toBe(drop);
    expect(queue[0]?.remaining).toBe(1);
    expect(takeFailure(queue, request('2'))).toBe(drop);
    expect(takeFailure(queue, request('2'))).toBeUndefined();
  });
});
