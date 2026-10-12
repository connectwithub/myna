import { describe, expect, it } from 'vitest';
import { statusEventName } from '../src/events/names.js';
import {
  type EventFor,
  toWebhookEvents,
  type WebhookEvent,
  type WebhookEventName,
} from '../src/index.js';

// How status events and the events of the other fields derive their fields in
// the cases around the edges: absent optional values, classified errors, ids
// that arrive as numbers, announced and completed category changes, and
// preference timestamps.

const WABA = '200000000000001';
const USER = '15550001111';
const METADATA = { display_phone_number: '15550000000', phone_number_id: '100000000000001' };
const ITEM_TIME = '1790000000';
const ENTRY_TIME = 1790000500;

function envelope(field: string, value: unknown, time?: number) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: WABA, ...(time === undefined ? {} : { time }), changes: [{ field, value }] }],
  };
}

function statusPayload(item: Record<string, unknown>) {
  return envelope('messages', {
    messaging_product: 'whatsapp',
    metadata: METADATA,
    statuses: [{ id: 'wamid.out1', timestamp: ITEM_TIME, recipient_id: USER, ...item }],
  });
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

const PRICING = { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' };
const CONVERSATION = {
  id: 'conversation-1',
  origin: { type: 'marketing' },
  expiration_timestamp: '1790086400',
};

describe('status events', () => {
  it('carries callbackData, pricing and conversation exactly as Meta sent them', () => {
    const event = eventOf(
      'status.delivered',
      statusPayload({
        status: 'delivered',
        biz_opaque_callback_data: 'campaign-7|batch-2',
        pricing: PRICING,
        conversation: CONVERSATION,
      }),
    );
    expect(event.callbackData).toBe('campaign-7|batch-2');
    expect(event.pricing).toEqual(PRICING);
    expect(event.conversation).toEqual(CONVERSATION);
    expect(event.recipientId).toBe(USER);
    expect(event.messageId).toBe('wamid.out1');
    expect(event.status).toBe('delivered');
  });

  it('gives callbackData, pricing and conversation undefined when Meta omits them', () => {
    const event = eventOf('status.read', statusPayload({ status: 'read' }));
    expect(event.callbackData).toBeUndefined();
    expect(event.pricing).toBeUndefined();
    expect(event.conversation).toBeUndefined();
    for (const field of ['callbackData', 'pricing', 'conversation']) {
      expect(event).toHaveProperty(field);
    }
  });

  it('keeps pricing fields Meta adds later', () => {
    const event = eventOf(
      'status.sent',
      statusPayload({ status: 'sent', pricing: { ...PRICING, tier: 'future' } }),
    );
    expect(event.pricing).toEqual({ ...PRICING, tier: 'future' });
  });

  it('has errors [] on every status that carries none', () => {
    for (const status of ['sent', 'delivered', 'read', 'played', 'failed', 'deleted']) {
      const { events } = toWebhookEvents(statusPayload({ status }));
      expect(events[0]).toMatchObject({ name: `status.${status}`, errors: [] });
    }
  });

  it('classifies a failed status’s error and takes details from error_data', () => {
    const wire = {
      code: 131047,
      title: 'Re-engagement message',
      message: 'Re-engagement message',
      error_data: { details: 'More than 24 hours have passed since the customer replied.' },
      href: 'https://example.invalid/errors',
    };
    const event = eventOf('status.failed', statusPayload({ status: 'failed', errors: [wire] }));
    expect(event.errors).toHaveLength(1);
    expect(event.errors[0]).toMatchObject({
      code: 131047,
      title: 'Re-engagement message',
      message: 'Re-engagement message',
      details: 'More than 24 hours have passed since the customer replied.',
      category: 'recipient',
      retryable: false,
    });
    expect(event.errors[0]?.raw).toEqual(wire);
  });

  it.each([
    [131047, 'recipient', false],
    [130429, 'rate_limit', true],
    [131000, 'transient', true],
    [132015, 'template', false],
    [190, 'auth', false],
    [999999, 'permanent', false],
  ])('classifies code %i as %s with retryable %s', (code, category, retryable) => {
    const event = eventOf(
      'status.failed',
      statusPayload({ status: 'failed', errors: [{ code, title: 'Problem' }] }),
    );
    expect(event.errors[0]).toMatchObject({ code, category, retryable });
  });

  it('classifies every error of a failed status, in the order Meta sent them', () => {
    const event = eventOf(
      'status.failed',
      statusPayload({ status: 'failed', errors: [{ code: 131026 }, { code: 130429 }] }),
    );
    expect(event.errors.map((error) => error.code)).toEqual([131026, 130429]);
  });

  it('leaves title, message and details undefined for an error that has only a code', () => {
    const event = eventOf(
      'status.failed',
      statusPayload({ status: 'failed', errors: [{ code: 131026 }] }),
    );
    const [error] = event.errors;
    expect(error).toBeDefined();
    expect(error?.title).toBeUndefined();
    expect(error?.message).toBeUndefined();
    expect(error?.details).toBeUndefined();
    expect(error).toHaveProperty('details');
  });

  it('classifies errors on a status that is not failed', () => {
    const event = eventOf(
      'status.delivered',
      statusPayload({ status: 'delivered', errors: [{ code: 131000 }] }),
    );
    expect(event.errors[0]).toMatchObject({ code: 131000, category: 'transient' });
  });

  it('keeps an undocumented status as status.unknown with the value Meta sent', () => {
    const event = eventOf('status.unknown', statusPayload({ status: 'future_status' }));
    expect(event.status).toBe('future_status');
    expect(event.key).toBe('status:wamid.out1:future_status');
  });

  it('takes occurredAt from the status timestamp, not from entry.time', () => {
    const payload = envelope(
      'messages',
      {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        statuses: [{ id: 'wamid.out1', status: 'read', timestamp: ITEM_TIME, recipient_id: USER }],
      },
      ENTRY_TIME,
    );
    expect(eventOf('status.read', payload).occurredAt).toEqual(new Date(1790000000 * 1000));
  });

  it('keeps group fields Meta sends on a status on the update', () => {
    const event = eventOf(
      'status.sent',
      statusPayload({
        status: 'sent',
        recipient_type: 'group',
        recipient_participant_id: '15550003333',
      }),
    );
    expect(event.update).toMatchObject({
      recipient_type: 'group',
      recipient_participant_id: '15550003333',
    });
  });

  it.each(['sent', 'delivered', 'read', 'played', 'failed', 'deleted', 'future_status'])(
    'names a %s status the way statusEventName does',
    (status) => {
      const { events } = toWebhookEvents(statusPayload({ status }));
      expect(events[0]?.name).toBe(statusEventName(status));
    },
  );
});

describe('classified errors on other events', () => {
  it('classifies an error of value.errors and gives it no key', () => {
    const wire = {
      code: 130429,
      title: 'Rate limit hit',
      message: 'Rate limit hit',
      error_data: { details: 'Cloud API message throughput has been reached.' },
    };
    const event = eventOf(
      'platform.error',
      envelope(
        'messages',
        { messaging_product: 'whatsapp', metadata: METADATA, errors: [wire] },
        ENTRY_TIME,
      ),
    );
    expect(event.key).toBeUndefined();
    expect(event.error).toMatchObject({
      code: 130429,
      details: 'Cloud API message throughput has been reached.',
      category: 'rate_limit',
      retryable: true,
    });
    expect(event.error.raw).toEqual(wire);
    expect(event.occurredAt).toEqual(new Date(ENTRY_TIME * 1000));
  });

  it('classifies an unlisted code of value.errors as permanent', () => {
    const event = eventOf(
      'platform.error',
      envelope('messages', {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        errors: [{ code: 999999 }],
      }),
    );
    expect(event.error).toMatchObject({ code: 999999, category: 'permanent', retryable: false });
    expect(event.occurredAt).toBeUndefined();
  });

  it('makes one platform.error per error, in order', () => {
    const { events } = toWebhookEvents(
      envelope('messages', {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        errors: [{ code: 131000 }, { code: 130429 }],
      }),
    );
    expect(events.map((event) => (event.name === 'platform.error' ? event.error.code : 0))).toEqual(
      [131000, 130429],
    );
  });
});

describe('template events', () => {
  it('gives templateId as a string whether Meta sent a number or a string', () => {
    const asNumber = eventOf(
      'template.status',
      envelope('message_template_status_update', {
        event: 'APPROVED',
        message_template_id: 1689556908129832,
      }),
    );
    const asString = eventOf(
      'template.quality',
      envelope('message_template_quality_update', {
        message_template_id: '1689556908129832',
        new_quality_score: 'GREEN',
      }),
    );
    expect(asNumber.templateId).toBe('1689556908129832');
    expect(asString.templateId).toBe('1689556908129832');
  });

  it('leaves name, language and reason undefined when Meta omits them', () => {
    const event = eventOf(
      'template.status',
      envelope('message_template_status_update', { event: 'PAUSED', message_template_id: 1 }),
    );
    expect(event.templateName).toBeUndefined();
    expect(event.language).toBeUndefined();
    expect(event.reason).toBeUndefined();
    expect(event.event).toBe('PAUSED');
  });

  it('gives a null reason as undefined', () => {
    const event = eventOf(
      'template.status',
      envelope('message_template_status_update', {
        event: 'APPROVED',
        message_template_id: 1,
        reason: null,
      }),
    );
    expect(event.reason).toBeUndefined();
  });

  it('keeps the rejection, disable and lock details on the update', () => {
    const rejected = eventOf(
      'template.status',
      envelope('message_template_status_update', {
        event: 'REJECTED',
        message_template_id: 2,
        message_template_name: 'abandoned_cart',
        message_template_language: 'en',
        reason: 'INVALID_FORMAT',
        rejection_info: { reason: 'Parameters are adjacent', recommendation: 'Add text' },
      }),
    );
    expect(rejected.reason).toBe('INVALID_FORMAT');
    expect(rejected.update).toMatchObject({ rejection_info: { recommendation: 'Add text' } });
    const disabled = eventOf(
      'template.status',
      envelope('message_template_status_update', {
        event: 'DISABLED',
        message_template_id: 3,
        disable_info: { disable_date: '1790000000' },
      }),
    );
    expect(disabled.update).toMatchObject({ disable_info: { disable_date: '1790000000' } });
  });

  it('leaves previousScore undefined when Meta sends no earlier score', () => {
    const event = eventOf(
      'template.quality',
      envelope('message_template_quality_update', {
        message_template_id: 1,
        new_quality_score: 'UNKNOWN',
      }),
    );
    expect(event.previousScore).toBeUndefined();
    expect(event.newScore).toBe('UNKNOWN');
  });

  it('reads an announced category change: the category it will get, and when', () => {
    const event = eventOf(
      'template.category',
      envelope('template_category_update', {
        message_template_id: 278077987957091,
        message_template_name: 'order_update',
        message_template_language: 'en',
        correct_category: 'MARKETING',
        new_category: 'UTILITY',
        category_update_timestamp: 1790086400,
      }),
    );
    expect(event.newCategory).toBe('UTILITY');
    expect(event.correctCategory).toBe('MARKETING');
    expect(event.effectiveAt).toEqual(new Date(1790086400 * 1000));
    expect(event.previousCategory).toBeUndefined();
  });

  it('reads a completed category change: the category before and after', () => {
    const event = eventOf(
      'template.category',
      envelope('template_category_update', {
        message_template_id: 278077987957091,
        previous_category: 'UTILITY',
        new_category: 'MARKETING',
      }),
    );
    expect(event.previousCategory).toBe('UTILITY');
    expect(event.newCategory).toBe('MARKETING');
    expect(event.correctCategory).toBeUndefined();
    expect(event.effectiveAt).toBeUndefined();
  });
});

describe('account and phone number events', () => {
  it('reads the event of an account update and keeps its details on the update', () => {
    const event = eventOf(
      'account.update',
      envelope(
        'account_update',
        {
          event: 'ACCOUNT_RESTRICTION',
          restriction_info: [{ restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING' }],
        },
        ENTRY_TIME,
      ),
    );
    expect(event.event).toBe('ACCOUNT_RESTRICTION');
    expect(event.update).toMatchObject({
      restriction_info: [{ restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING' }],
    });
    expect(event.phoneNumberId).toBeUndefined();
  });

  it('reads the event of a phone number quality update and keeps the limits on the update', () => {
    const event = eventOf(
      'phone_number.quality',
      envelope(
        'phone_number_quality_update',
        {
          display_phone_number: '15550000000',
          event: 'UPGRADE',
          old_limit: 'TIER_2K',
          current_limit: 'TIER_10K',
          max_daily_conversations_per_business: 'TIER_10K',
        },
        ENTRY_TIME,
      ),
    );
    expect(event.event).toBe('UPGRADE');
    expect(event.update).toMatchObject({ old_limit: 'TIER_2K', current_limit: 'TIER_10K' });
    expect(event.displayPhoneNumber).toBeUndefined();
  });

  it('reads a name decision and the requested name', () => {
    const event = eventOf(
      'phone_number.name',
      envelope(
        'phone_number_name_update',
        {
          display_phone_number: '15550000000',
          decision: 'REJECTED',
          requested_verified_name: 'Myna Test',
          rejection_reason: 'NAME_NOT_ALLOWED',
        },
        ENTRY_TIME,
      ),
    );
    expect(event.decision).toBe('REJECTED');
    expect(event.requestedName).toBe('Myna Test');
    expect(event.update).toMatchObject({ rejection_reason: 'NAME_NOT_ALLOWED' });
  });

  it('leaves requestedName undefined when Meta omits it', () => {
    const event = eventOf(
      'phone_number.name',
      envelope('phone_number_name_update', { decision: 'PENDING' }, ENTRY_TIME),
    );
    expect(event.requestedName).toBeUndefined();
    expect(event).toHaveProperty('requestedName');
  });

  it('reads a username status change, with its context', () => {
    const update = {
      display_phone_number: '15550000000',
      username: 'myna.shop',
      status: 'approved',
      context: 'revoked',
    };
    const event = eventOf(
      'phone_number.username',
      envelope('business_username_updates', update, ENTRY_TIME),
    );
    expect(event).toMatchObject({
      key: `phone_number.username:${WABA}:15550000000:approved:myna.shop:${ENTRY_TIME}`,
      field: 'business_username_updates',
      username: 'myna.shop',
      status: 'approved',
      context: 'revoked',
      update,
      occurredAt: new Date(ENTRY_TIME * 1000),
    });
    expect(event.displayPhoneNumber).toBeUndefined();
  });

  it('gives a deleted username no username, and context undefined when Meta omits it', () => {
    const event = eventOf(
      'phone_number.username',
      envelope(
        'business_username_updates',
        { display_phone_number: '15550000000', status: 'deleted' },
        ENTRY_TIME,
      ),
    );
    expect(event.username).toBeUndefined();
    expect(event).toHaveProperty('username');
    expect(event.context).toBeUndefined();
    expect(event).toHaveProperty('context');
    expect(event.key).toBe(`phone_number.username:${WABA}:15550000000:deleted::${ENTRY_TIME}`);
  });

  it('keeps a username status Meta does not document, and reports a change without one', () => {
    const event = eventOf(
      'phone_number.username',
      envelope(
        'business_username_updates',
        { display_phone_number: '15550000000', username: 'myna.shop', status: 'suspended' },
        ENTRY_TIME,
      ),
    );
    expect(event.status).toBe('suspended');
    const { events, issues } = toWebhookEvents(
      envelope('business_username_updates', { display_phone_number: '15550000000' }, ENTRY_TIME),
    );
    expect(events).toEqual([]);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toEqual(['entry', 0, 'changes', 0, 'value', 'status']);
  });
});

describe('user preference events', () => {
  const preferences = (items: ReadonlyArray<Record<string, unknown>>, time?: number) =>
    envelope(
      'user_preferences',
      {
        messaging_product: 'whatsapp',
        metadata: METADATA,
        contacts: [{ wa_id: USER }],
        user_preferences: items,
      },
      time,
    );
  const stop = {
    wa_id: USER,
    detail: 'User requested to stop marketing messages',
    category: 'marketing_messages',
    value: 'stop',
    timestamp: 1790000300,
  };

  it('reads who changed what, and whether they stopped or resumed', () => {
    const stopped = eventOf('user.preference', preferences([stop]));
    expect(stopped).toMatchObject({
      waId: USER,
      category: 'marketing_messages',
      preference: 'stop',
      phoneNumberId: '100000000000001',
    });
    const resumed = eventOf(
      'user.preference',
      preferences([
        { ...stop, value: 'resume', detail: 'User requested to resume marketing messages' },
      ]),
    );
    expect(resumed.preference).toBe('resume');
    expect(resumed.update).toMatchObject({ detail: 'User requested to resume marketing messages' });
  });

  it('takes occurredAt from the item’s timestamp, as a number or as a string', () => {
    const asNumber = eventOf('user.preference', preferences([stop], ENTRY_TIME));
    const asString = eventOf(
      'user.preference',
      preferences([{ ...stop, timestamp: '1790000300' }], ENTRY_TIME),
    );
    expect(asNumber.occurredAt).toEqual(new Date(1790000300 * 1000));
    expect(asString.occurredAt).toEqual(new Date(1790000300 * 1000));
  });

  it('falls back to entry.time, and then to undefined', () => {
    const { timestamp: _timestamp, ...untimed } = stop;
    expect(eventOf('user.preference', preferences([untimed], ENTRY_TIME)).occurredAt).toEqual(
      new Date(ENTRY_TIME * 1000),
    );
    expect(eventOf('user.preference', preferences([untimed])).occurredAt).toBeUndefined();
  });

  it('makes one event per item, in order, each with its own key', () => {
    const other = { ...stop, wa_id: '15550002222', value: 'resume' };
    const { events, issues } = toWebhookEvents(preferences([stop, other]));
    expect(issues).toEqual([]);
    expect(events.map((event) => event.key)).toEqual([
      `user.preference:${USER}:marketing_messages:stop:1790000300`,
      'user.preference:15550002222:marketing_messages:resume:1790000300',
    ]);
  });
});

describe('changes Myna does not type', () => {
  it('keeps the value of an unknown field whole', () => {
    const value = { event: 'FLOW_STATUS_CHANGE', flow_id: '1', nested: { a: [1, 2] } };
    const event = eventOf('change.unknown', envelope('flows', value, ENTRY_TIME));
    expect(event.value).toEqual(value);
    expect(event.key).toBeUndefined();
    expect(event.field).toBe('flows');
    expect(event.occurredAt).toEqual(new Date(ENTRY_TIME * 1000));
  });

  it('keeps the value of a messages change that has no messages, statuses or errors', () => {
    const value = { messaging_product: 'whatsapp', metadata: METADATA, future_list: [1] };
    const event = eventOf('change.unknown', envelope('messages', value));
    expect(event.value).toEqual(value);
    expect(event.phoneNumberId).toBe('100000000000001');
  });
});
