import type {
  BusinessUsernameUpdate,
  PhoneNumberNameUpdate,
  PhoneNumberQualityUpdate,
} from '@mynakit/cloud-api';
import type { BuildInput } from '../types.js';
import { type Builders, envelope, numericTime } from './context.js';

/** The phone number event names. */
type PhoneNumberName = Extract<keyof BuildInput, `phone_number.${string}`>;

/** One builder per phone number event name. They name the number by its display form only. */
export const phoneNumberBuilders: Builders<PhoneNumberName> = {
  /**
   * A throughput upgrade by default. The limit goes in
   * `max_daily_conversations_per_business`, which replaced `current_limit`.
   */
  'phone_number.quality': (context, input) => {
    const update: PhoneNumberQualityUpdate = {
      display_phone_number: context.displayPhoneNumber,
      event: input.event ?? 'THROUGHPUT_UPGRADE',
      max_daily_conversations_per_business: input.dailyConversationLimit ?? 'TIER_UNLIMITED',
    };
    return envelope(
      context,
      'phone_number_quality_update',
      update,
      numericTime(input.time, context),
    );
  },

  /** An approved display name by default; `rejection_reason` is `null` unless one is given. */
  'phone_number.name': (context, input) => {
    const update: PhoneNumberNameUpdate = {
      display_phone_number: context.displayPhoneNumber,
      decision: input.decision ?? 'APPROVED',
      requested_verified_name: input.requestedName ?? 'Myna Test',
      rejection_reason: input.rejectionReason ?? null,
    };
    return envelope(context, 'phone_number_name_update', update, numericTime(input.time, context));
  },

  /**
   * An approved username by default. A `deleted` one carries no `username`, and
   * `context` is sent only when given.
   */
  'phone_number.username': (context, input) => {
    const status = input.status ?? 'approved';
    const update: BusinessUsernameUpdate = {
      display_phone_number: context.displayPhoneNumber,
      ...(status === 'deleted' ? {} : { username: input.username ?? 'myna.test' }),
      status,
      ...(input.context === undefined ? {} : { context: input.context }),
    };
    return envelope(context, 'business_username_updates', update, numericTime(input.time, context));
  },
};
