import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type Campaign,
  type CampaignInput,
  CampaignInputSchema,
  type CampaignRecipient,
  CampaignRecipientSchema,
  type CampaignTemplate,
  type StatusUpdate,
  StatusUpdateSchema,
} from '../src/index.js';

const input: CampaignInput = {
  id: 'spring-sale',
  phoneNumberId: '100000000000001',
  template: { name: 'offer', language: 'en_US', body: ['Myna'] },
  audience: { list: 'spring' },
};

const BAD_CHARACTERS = [':', '|', '*', '?', '[', ' '];

describe('CampaignInputSchema', () => {
  it('accepts a campaign and keeps its fields', () => {
    expect(CampaignInputSchema.parse(input)).toEqual(input);
    const full = {
      ...input,
      tenantId: 'acme',
      metadata: { owner: 'ops', tags: ['a'], n: 1, ok: true, none: null },
      template: {
        name: 'offer',
        language: 'en_US',
        components: [{ type: 'body', parameters: [] }],
      },
    };
    expect(CampaignInputSchema.parse(full)).toEqual(full);
  });

  it('stores a start time as epoch milliseconds, from a Date or a number', () => {
    const at = new Date('2026-10-02T09:00:00Z');
    expect(CampaignInputSchema.parse({ ...input, startAt: at }).startAt).toBe(at.getTime());
    expect(CampaignInputSchema.parse({ ...input, startAt: at.getTime() }).startAt).toBe(
      at.getTime(),
    );
    for (const startAt of [new Date('nope'), -1, 1.5, '2026-10-02']) {
      expect(CampaignInputSchema.safeParse({ ...input, startAt }).success, String(startAt)).toBe(
        false,
      );
    }
  });

  it.each(BAD_CHARACTERS)('refuses ids with %j in them', (character) => {
    expect(CampaignInputSchema.safeParse({ ...input, id: `a${character}b` }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...input, tenantId: `a${character}b` }).success).toBe(
      false,
    );
  });

  it('refuses ids that are empty, too long or reserved', () => {
    for (const id of ['', 'a'.repeat(65), 'scheduled', 'bucket']) {
      expect(CampaignInputSchema.safeParse({ ...input, id }).success, id).toBe(false);
    }
    expect(CampaignInputSchema.safeParse({ ...input, id: 'a'.repeat(64) }).success).toBe(true);
  });

  it('refuses a template with both values and components, or with neither name nor language', () => {
    const both = { name: 'offer', language: 'en_US', body: ['x'], components: [] };
    expect(CampaignInputSchema.safeParse({ ...input, template: both }).success).toBe(false);
    expect(CampaignInputSchema.safeParse({ ...input, template: { name: 'offer' } }).success).toBe(
      false,
    );
    expect(
      CampaignInputSchema.safeParse({ ...input, template: { language: 'en_US' } }).success,
    ).toBe(false);
    const header = { name: 'offer', language: 'en_US', header: 'not an object' };
    expect(CampaignInputSchema.safeParse({ ...input, template: header }).success).toBe(false);
  });

  it('refuses unknown fields, so a misspelt start time cannot start a campaign at once', () => {
    expect(CampaignInputSchema.safeParse({ ...input, startsAt: Date.now() + 60_000 }).success).toBe(
      false,
    );
  });

  it('refuses metadata and audience references that are not JSON', () => {
    expect(CampaignInputSchema.safeParse({ ...input, metadata: { f: () => 1 } }).success).toBe(
      false,
    );
    expect(CampaignInputSchema.safeParse({ ...input, audience: undefined }).success).toBe(false);
  });
});

describe('CampaignRecipientSchema', () => {
  it('accepts a recipient with its own template values, and drops unknown fields', () => {
    const recipient = {
      to: '+15550001234',
      key: 'contact-1',
      header: { type: 'text', text: 'Hi' },
      body: { name: 'Ada' },
      buttons: [{ type: 'quick_reply', index: 0, payload: 'yes' }],
    };
    expect(CampaignRecipientSchema.parse({ ...recipient, nickname: 'A' })).toEqual(recipient);
  });

  it.each(BAD_CHARACTERS)('refuses keys with %j in them', (character) => {
    expect(
      CampaignRecipientSchema.safeParse({ to: '15550001234', key: `a${character}b` }).success,
    ).toBe(false);
  });

  it('refuses keys that are too long, and numbers that are not phone numbers', () => {
    expect(
      CampaignRecipientSchema.safeParse({ to: '15550001234', key: 'k'.repeat(129) }).success,
    ).toBe(false);
    expect(
      CampaignRecipientSchema.safeParse({ to: '15550001234', key: 'k'.repeat(128) }).success,
    ).toBe(true);
    for (const to of ['', 'abc', '12345', '+1 555 000 1234']) {
      expect(CampaignRecipientSchema.safeParse({ to }).success, to).toBe(false);
    }
  });

  it('refuses button values without a type and an index', () => {
    expect(
      CampaignRecipientSchema.safeParse({
        to: '15550001234',
        buttons: [{ type: 'url', text: 'x' }],
      }).success,
    ).toBe(false);
  });
});

describe('StatusUpdateSchema', () => {
  it('takes a status webhook’s fields with their wire-format errors and pricing', () => {
    const update = {
      messageId: 'wamid.x',
      status: 'failed',
      timestamp: '1790000000',
      callbackData: 'mc1|c1|1|r1',
      errors: [{ code: 131049, title: 'Not delivered', extra: 1 }],
      pricing: { type: 'regular', billable: true, pricing_model: 'PMP', category: 'marketing' },
    };
    expect(StatusUpdateSchema.parse(update)).toEqual(update);
    expect(
      StatusUpdateSchema.parse({ messageId: 'wamid.x', status: 'played', timestamp: 1790000000 }),
    ).toEqual({
      messageId: 'wamid.x',
      status: 'played',
      timestamp: 1790000000,
    });
  });

  it('accepts undefined optional fields, as a one-line webhook glue passes them', () => {
    const s: { biz_opaque_callback_data?: string } = {};
    expect(
      StatusUpdateSchema.safeParse({
        messageId: 'wamid.x',
        status: 'sent',
        timestamp: '1',
        callbackData: s.biz_opaque_callback_data,
        errors: undefined,
        pricing: undefined,
      }).success,
    ).toBe(true);
  });

  it('refuses an update without a message id, status or timestamp', () => {
    expect(StatusUpdateSchema.safeParse({ status: 'sent', timestamp: '1' }).success).toBe(false);
    expect(StatusUpdateSchema.safeParse({ messageId: 'wamid.x', timestamp: '1' }).success).toBe(
      false,
    );
    expect(
      StatusUpdateSchema.safeParse({ messageId: '', status: 'sent', timestamp: '1' }).success,
    ).toBe(false);
    expect(StatusUpdateSchema.safeParse({ messageId: 'wamid.x', status: 'sent' }).success).toBe(
      false,
    );
  });
});

describe('schema types', () => {
  it('describe the public types', () => {
    expectTypeOf<CampaignRecipient>().toHaveProperty('to').toEqualTypeOf<string>();
    expectTypeOf<CampaignInput['startAt']>().toEqualTypeOf<Date | number | undefined>();
    expectTypeOf<Campaign['startAt']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Campaign['template']>().toEqualTypeOf<CampaignTemplate>();
    expectTypeOf<StatusUpdate['timestamp']>().toEqualTypeOf<string | number>();
  });
});
