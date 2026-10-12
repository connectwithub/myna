import type { InboundMessage } from '@mynakit/cloud-api';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { eventBase, fromUnixSeconds } from '../src/events/base.js';
import {
  accountUpdateKey,
  messageKey,
  phoneNumberNameKey,
  phoneNumberQualityKey,
  phoneNumberUsernameKey,
  statusKey,
  templateCategoryKey,
  templateQualityKey,
  templateStatusKey,
  userPreferenceKey,
} from '../src/events/keys.js';
import {
  EVENT_GROUPS,
  groupOf,
  isWebhookEventName,
  messageEventName,
  statusEventName,
} from '../src/events/names.js';
import {
  type EventFor,
  type MessageEvent,
  type StatusEvent,
  WEBHOOK_EVENT_NAMES,
  type WebhookEvent,
  type WebhookEventName,
} from '../src/index.js';

const message = (fields: Record<string, unknown>) =>
  ({ from: '15550001111', id: 'wamid.1', timestamp: '1790000000', ...fields }) as InboundMessage;

describe('WEBHOOK_EVENT_NAMES', () => {
  it('lists the 36 events in table order, each once', () => {
    expect(WEBHOOK_EVENT_NAMES).toHaveLength(36);
    expect(new Set(WEBHOOK_EVENT_NAMES).size).toBe(36);
    expect(WEBHOOK_EVENT_NAMES.slice(0, 3)).toEqual([
      'message.text',
      'message.image',
      'message.video',
    ]);
    expect(WEBHOOK_EVENT_NAMES.slice(18, 27)).toEqual([
      'message.unknown',
      'status.sent',
      'status.delivered',
      'status.read',
      'status.played',
      'status.failed',
      'status.deleted',
      'status.unknown',
      'platform.error',
    ]);
    expect(WEBHOOK_EVENT_NAMES.slice(27)).toEqual([
      'template.status',
      'template.quality',
      'template.category',
      'account.update',
      'phone_number.quality',
      'phone_number.name',
      'phone_number.username',
      'change.unknown',
      'user.preference',
    ]);
  });

  it('matches the names of the event types', () => {
    expectTypeOf<WebhookEvent['name']>().toEqualTypeOf<WebhookEventName>();
  });
});

describe('groups', () => {
  it('take the part of a name before the dot', () => {
    expect(groupOf('message.button_reply')).toBe('message');
    expect(groupOf('phone_number.quality')).toBe('phone_number');
    expect(groupOf('user.preference')).toBe('user');
  });

  it('are listed in the order their first event appears', () => {
    const firstSeen = [...new Set(WEBHOOK_EVENT_NAMES.map(groupOf))];
    expect(EVENT_GROUPS).toEqual(firstSeen);
  });
});

describe('isWebhookEventName', () => {
  it('accepts the listed names only', () => {
    expect(WEBHOOK_EVENT_NAMES.every(isWebhookEventName)).toBe(true);
    expect(isWebhookEventName('message')).toBe(false);
    expect(isWebhookEventName('message.nope')).toBe(false);
    expect(isWebhookEventName(1)).toBe(false);
  });
});

describe('messageEventName', () => {
  it.each([
    ['text', 'message.text'],
    ['image', 'message.image'],
    ['contacts', 'message.contacts'],
    ['button', 'message.button'],
    ['order', 'message.order'],
    ['system', 'message.system'],
    ['unsupported', 'message.unsupported'],
    ['edit', 'message.edit'],
    ['revoke', 'message.revoke'],
    ['future_type', 'message.unknown'],
  ])('names a %s message %s', (type, name) => {
    expect(messageEventName(message({ type }))).toBe(name);
  });

  it.each([
    [{ type: 'button_reply' }, 'message.button_reply'],
    [{ type: 'list_reply' }, 'message.list_reply'],
    [{ type: 'nfm_reply', nfm_reply: { name: 'flow', response_json: '{}' } }, 'message.flow_reply'],
    [{ type: 'nfm_reply', nfm_reply: { response_json: '{}' } }, 'message.flow_reply'],
    [
      { type: 'nfm_reply', nfm_reply: { name: 'address_message', response_json: '{}' } },
      'message.unknown',
    ],
    [{ type: 'future_reply' }, 'message.unknown'],
  ])('names an interactive %j reply %s', (interactive, name) => {
    expect(messageEventName(message({ type: 'interactive', interactive }))).toBe(name);
  });
});

describe('statusEventName', () => {
  it('names each documented status, and any other status.unknown', () => {
    expect(
      ['sent', 'delivered', 'read', 'played', 'failed', 'deleted'].map(statusEventName),
    ).toEqual([
      'status.sent',
      'status.delivered',
      'status.read',
      'status.played',
      'status.failed',
      'status.deleted',
    ]);
    expect(statusEventName('future_status')).toBe('status.unknown');
  });
});

describe('dedupe keys', () => {
  it('key a message by its id', () => {
    expect(messageKey('wamid.1')).toBe('message:wamid.1');
  });

  it('key a status by message id and status', () => {
    expect(statusKey('wamid.1', 'read')).toBe('status:wamid.1:read');
  });

  it('key template updates by template id, new value and entry time', () => {
    expect(templateStatusKey('4', 'APPROVED', 1790000000)).toBe(
      'template.status:4:APPROVED:1790000000',
    );
    expect(templateQualityKey('4', 'RED', 1790000000)).toBe('template.quality:4:RED:1790000000');
    expect(templateCategoryKey('4', 'MARKETING', 1790000000)).toBe(
      'template.category:4:MARKETING:1790000000',
    );
  });

  it('key account and phone number updates by business account and entry time', () => {
    expect(accountUpdateKey('2', 'ACCOUNT_DELETED', 1790000000)).toBe(
      'account.update:2:ACCOUNT_DELETED:1790000000',
    );
    expect(phoneNumberQualityKey('2', '15550000000', 'ONBOARDING', 1790000000)).toBe(
      'phone_number.quality:2:15550000000:ONBOARDING:1790000000',
    );
    expect(phoneNumberNameKey('2', '15550000000', 'APPROVED', 1790000000)).toBe(
      'phone_number.name:2:15550000000:APPROVED:1790000000',
    );
    expect(phoneNumberUsernameKey('2', '15550000000', 'approved', 'myna.test', 1790000000)).toBe(
      'phone_number.username:2:15550000000:approved:myna.test:1790000000',
    );
  });

  it('key a preference change by user, category, value and its own timestamp', () => {
    expect(userPreferenceKey('15550001111', 'marketing_messages', 'stop', 1790000000)).toBe(
      'user.preference:15550001111:marketing_messages:stop:1790000000',
    );
  });

  it('key a preference change by the business-scoped user id first, with or without the wa_id', () => {
    expect(
      userPreferenceKey(undefined, 'marketing_messages', 'stop', 1790000000, 'US.4821093716'),
    ).toBe('user.preference:US.4821093716:marketing_messages:stop:1790000000');
    expect(
      userPreferenceKey('15550001111', 'marketing_messages', 'stop', 1790000000, 'US.4821093716'),
    ).toBe('user.preference:US.4821093716:marketing_messages:stop:1790000000');
  });

  it('leave an absent part empty', () => {
    expect(templateStatusKey('4', 'APPROVED', undefined)).toBe('template.status:4:APPROVED:');
    expect(phoneNumberNameKey('2', undefined, 'PENDING', undefined)).toBe(
      'phone_number.name:2::PENDING:',
    );
    expect(userPreferenceKey('1', 'c', 'v', undefined)).toBe('user.preference:1:c:v:');
    expect(phoneNumberUsernameKey('2', '15550000000', 'deleted', undefined, 1790000000)).toBe(
      'phone_number.username:2:15550000000:deleted::1790000000',
    );
  });

  it('tell genuine repeats of a template update apart by time', () => {
    const keys = [1, 2, 3].map((time) => templateStatusKey('4', 'APPROVED', time));
    expect(new Set(keys).size).toBe(3);
  });
});

describe('fromUnixSeconds', () => {
  it('reads seconds as a number or a string', () => {
    expect(fromUnixSeconds(1790000000)).toEqual(new Date(1790000000 * 1000));
    expect(fromUnixSeconds('1790000000')).toEqual(new Date(1790000000 * 1000));
  });

  it('is undefined for an absent or unreadable value', () => {
    expect(fromUnixSeconds(undefined)).toBeUndefined();
    expect(fromUnixSeconds('')).toBeUndefined();
    expect(fromUnixSeconds('soon')).toBeUndefined();
  });
});

describe('eventBase', () => {
  it('copies the change context and sets the name, key and time', () => {
    const at = new Date(0);
    expect(
      eventBase(
        {
          field: 'messages',
          wabaId: '2',
          time: undefined,
          phoneNumberId: '1',
          displayPhoneNumber: '15550000000',
          contacts: [],
        },
        'message.text',
        'message:wamid.1',
        at,
      ),
    ).toEqual({
      name: 'message.text',
      key: 'message:wamid.1',
      field: 'messages',
      wabaId: '2',
      phoneNumberId: '1',
      displayPhoneNumber: '15550000000',
      occurredAt: at,
    });
  });
});

describe('event types', () => {
  it('select one event for a name, a union for a group, everything for *', () => {
    expectTypeOf<EventFor<'message.image'>>().toEqualTypeOf<MessageEvent<'image'>>();
    expectTypeOf<EventFor<'status'>>().toEqualTypeOf<StatusEvent>();
    expectTypeOf<EventFor<'*'>>().toEqualTypeOf<WebhookEvent>();
    expectTypeOf<EventFor<'phone_number'>['name']>().toEqualTypeOf<
      'phone_number.quality' | 'phone_number.name' | 'phone_number.username'
    >();
  });

  it('give each message kind its own fields and wire message', () => {
    expectTypeOf<MessageEvent<'image'>['mediaId']>().toEqualTypeOf<string>();
    expectTypeOf<MessageEvent<'image'>['message']['image']['id']>().toEqualTypeOf<string>();
    expectTypeOf<
      MessageEvent<'button_reply'>['message']['interactive']['button_reply']['id']
    >().toEqualTypeOf<string>();
    expectTypeOf<
      MessageEvent<'flow_reply'>['message']['interactive']['nfm_reply']['response_json']
    >().toEqualTypeOf<string>();
    expectTypeOf<MessageEvent<'text'>>().not.toHaveProperty('mediaId');
    expectTypeOf<MessageEvent<'unknown'>['type']>().toEqualTypeOf<string>();
  });

  it('give status events their status and classified errors', () => {
    expectTypeOf<StatusEvent<'read'>['status']>().toEqualTypeOf<'read'>();
    expectTypeOf<StatusEvent<'unknown'>['status']>().toEqualTypeOf<string>();
    expectTypeOf<EventFor<'status'>['errors'][number]['category']>().toEqualTypeOf<
      'auth' | 'rate_limit' | 'template' | 'recipient' | 'transient' | 'permanent'
    >();
  });
});
