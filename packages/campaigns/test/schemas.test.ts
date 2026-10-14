import type { SendTarget } from '@mynakit/cloud-api';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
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
      CampaignRecipientSchema.safeParse({ to: '15550001234', key: 'k'.repeat(136) }).success,
    ).toBe(false);
    expect(
      CampaignRecipientSchema.safeParse({ to: '15550001234', key: 'k'.repeat(135) }).success,
    ).toBe(true);
    for (const to of ['', 'abc', '12345', '+1 555 000 1234']) {
      expect(CampaignRecipientSchema.safeParse({ to }).success, to).toBe(false);
    }
  });

  it('accepts a recipient by business-scoped user id or parent BSUID', () => {
    for (const recipient of ['US.abc123', 'US.ENT.abc123', `US.${'a'.repeat(128)}`]) {
      expect(CampaignRecipientSchema.parse({ recipient, key: 'contact-1' }), recipient).toEqual({
        recipient,
        key: 'contact-1',
      });
    }
    expect(CampaignRecipientSchema.parse({ recipient: 'US.abc123' })).toEqual({
      recipient: 'US.abc123',
    });
  });

  it('refuses a malformed business-scoped user id', () => {
    for (const recipient of [
      '',
      'abc123',
      'us.abc123',
      'USA.abc123',
      'US-abc123',
      'US.',
      'US.abc_123',
      'US.ent.abc123',
      `US.${'a'.repeat(129)}`,
      '15550001234',
    ]) {
      expect(CampaignRecipientSchema.safeParse({ recipient }).success, recipient).toBe(false);
    }
  });

  it('refuses a recipient with neither to nor recipient, naming both fields', () => {
    const result = CampaignRecipientSchema.safeParse({ key: 'contact-1' });
    expect(result.success).toBe(false);
    const issues = result.error?.issues ?? [];
    expect(issues.map((i) => i.path)).toEqual([['to'], ['recipient']]);
    for (const issue of issues) {
      expect(issue.message).toBe(
        'expected a phone number in to or a business-scoped user id in recipient',
      );
    }
  });

  it('refuses a recipient with both to and recipient, naming both fields', () => {
    const result = CampaignRecipientSchema.safeParse({
      to: '15550001234',
      recipient: 'US.abc123',
    });
    expect(result.success).toBe(false);
    const issues = result.error?.issues ?? [];
    expect(issues.map((i) => i.path)).toEqual([['to'], ['recipient']]);
    for (const issue of issues) {
      expect(issue.message).toBe(
        'expected to or recipient, not both: Meta would send to to and ignore recipient',
      );
    }
  });

  it('keeps its shape readable and extendable, though the refinement rules out pick', () => {
    expect(Object.keys(CampaignRecipientSchema.shape)).toEqual([
      'to',
      'recipient',
      'key',
      'header',
      'body',
      'buttons',
    ]);
    const extended = CampaignRecipientSchema.extend({ segment: CampaignRecipientSchema.shape.key });
    expect(extended.parse({ recipient: 'US.abc123', segment: 'new' })).toEqual({
      recipient: 'US.abc123',
      segment: 'new',
    });
    expect(() => CampaignRecipientSchema.pick({ to: true })).toThrow();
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
    expectTypeOf<CampaignRecipient['to']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<CampaignRecipient['recipient']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<CampaignInput['startAt']>().toEqualTypeOf<Date | number | undefined>();
    expectTypeOf<Campaign['startAt']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Campaign['template']>().toEqualTypeOf<CampaignTemplate>();
    expectTypeOf<StatusUpdate['timestamp']>().toEqualTypeOf<string | number>();
  });
});

describe('CampaignRecipient', () => {
  it("is cloud-api's send target with a key and template values", () => {
    expectTypeOf<CampaignRecipient>().toExtend<SendTarget>();
    expectTypeOf<CampaignRecipient>().toExtend<z.input<typeof CampaignRecipientSchema>>();
    expectTypeOf({ to: '15550001234', key: 'a' }).toExtend<CampaignRecipient>();
    expectTypeOf({ recipient: 'US.abc123', body: ['Ada'] }).toExtend<CampaignRecipient>();
  });

  it('takes exactly one of to and recipient', () => {
    const byPhone: CampaignRecipient = { to: '15550001234' };
    const byUserId: CampaignRecipient = { recipient: 'US.abc123', key: 'contact-1' };
    // @ts-expect-error: both to and recipient
    const both: CampaignRecipient = { to: '15550001234', recipient: 'US.abc123' };
    // @ts-expect-error: neither to nor recipient
    const neither: CampaignRecipient = { key: 'contact-1' };
    // @ts-expect-error: neither to nor recipient, nothing else
    const empty: CampaignRecipient = {};
    expect(CampaignRecipientSchema.safeParse(byPhone).success).toBe(true);
    expect(CampaignRecipientSchema.safeParse(byUserId).success).toBe(true);
    for (const value of [both, neither, empty]) {
      expect(CampaignRecipientSchema.safeParse(value).success).toBe(false);
    }
  });
});
