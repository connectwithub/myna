import { describe, expect, it, vi } from 'vitest';
import { CloudApiClient } from '../src/index.js';
import { MediaApi } from '../src/resources/media.js';
import { BusinessProfileApi, PhoneNumberApi } from '../src/resources/phone-number.js';
import { TemplatesApi } from '../src/resources/templates.js';

// Each resource keeps its transport private, so record what the client hands
// to each constructor instead.
const constructedWith = vi.hoisted(() => new Map<string, unknown[]>());

vi.mock('../src/resources/media.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/resources/media.js')>();
  class MediaApi extends actual.MediaApi {
    constructor(...args: ConstructorParameters<typeof actual.MediaApi>) {
      super(...args);
      constructedWith.set('MediaApi', args);
    }
  }
  return { ...actual, MediaApi };
});

vi.mock('../src/resources/templates.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/resources/templates.js')>();
  class TemplatesApi extends actual.TemplatesApi {
    constructor(...args: ConstructorParameters<typeof actual.TemplatesApi>) {
      super(...args);
      constructedWith.set('TemplatesApi', args);
    }
  }
  return { ...actual, TemplatesApi };
});

vi.mock('../src/resources/phone-number.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/resources/phone-number.js')>();
  class PhoneNumberApi extends actual.PhoneNumberApi {
    constructor(...args: ConstructorParameters<typeof actual.PhoneNumberApi>) {
      super(...args);
      constructedWith.set('PhoneNumberApi', args);
    }
  }
  class BusinessProfileApi extends actual.BusinessProfileApi {
    constructor(...args: ConstructorParameters<typeof actual.BusinessProfileApi>) {
      super(...args);
      constructedWith.set('BusinessProfileApi', args);
    }
  }
  return { ...actual, PhoneNumberApi, BusinessProfileApi };
});

describe('CloudApiClient', () => {
  it('requires a phone number id', () => {
    expect(() => new CloudApiClient({ accessToken: 't', phoneNumberId: '' })).toThrow(
      'phoneNumberId is required',
    );
  });

  it('exposes the business account id read-only', () => {
    const wa = new CloudApiClient({ accessToken: 't', phoneNumberId: '1', businessAccountId: '2' });
    expect(wa.businessAccountId).toBe('2');

    // Compile-time check only; never called.
    const assign = () => {
      // @ts-expect-error businessAccountId is read-only
      wa.businessAccountId = '3';
    };
    expect(assign).toBeTypeOf('function');
  });

  it('leaves the business account id undefined when it is not configured', () => {
    const wa = new CloudApiClient({ accessToken: 't', phoneNumberId: '1' });
    expect(wa.businessAccountId).toBeUndefined();
  });

  it('hands its one transport to every resource', () => {
    constructedWith.clear();
    const wa = new CloudApiClient({ accessToken: 't', phoneNumberId: '1', businessAccountId: '2' });

    expect(wa.media).toBeInstanceOf(MediaApi);
    expect(wa.templates).toBeInstanceOf(TemplatesApi);
    expect(wa.phoneNumber).toBeInstanceOf(PhoneNumberApi);
    expect(wa.businessProfile).toBeInstanceOf(BusinessProfileApi);

    const expected: Record<string, string> = {
      MediaApi: '1',
      TemplatesApi: '2',
      PhoneNumberApi: '1',
      BusinessProfileApi: '1',
    };
    for (const [name, id] of Object.entries(expected)) {
      const args = constructedWith.get(name);
      expect(args?.[0], name).toBe(wa.transport);
      expect(args?.[1], name).toBe(id);
    }
  });

  it('passes an absent business account id on to templates', () => {
    constructedWith.clear();
    new CloudApiClient({ accessToken: 't', phoneNumberId: '1' });
    expect(constructedWith.get('TemplatesApi')?.[1]).toBeUndefined();
  });
});
