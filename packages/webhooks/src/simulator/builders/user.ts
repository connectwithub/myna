import type { UserPreferencesUpdate } from '@mynakit/cloud-api';
import { type Builders, envelope, numericTime, optional, sampleUserId } from './context.js';

/**
 * `user.preference`: a user stopped (default) or resumed marketing messages.
 * Meta sends the change's time as a number of Unix seconds and names the user
 * in `contacts` without a profile. With `waId: null` the user is named by the
 * business-scoped `user_id` alone, as Meta does when it cannot share the number.
 */
export const userBuilders: Builders<'user.preference'> = {
  'user.preference': (context, input) => {
    const waId = input.waId === null ? undefined : (input.waId ?? context.user);
    const userId = input.userId ?? (input.waId === null ? sampleUserId(context.user) : undefined);
    const category = input.category ?? 'marketing_messages';
    const preference = input.preference ?? 'stop';
    const described =
      category === 'marketing_messages' && (preference === 'stop' || preference === 'resume');
    const update: UserPreferencesUpdate = {
      messaging_product: 'whatsapp',
      metadata: {
        display_phone_number: context.displayPhoneNumber,
        phone_number_id: context.phoneNumberId,
      },
      contacts: [{ ...optional('wa_id', waId), ...optional('user_id', userId) }],
      user_preferences: [
        {
          ...optional('wa_id', waId),
          ...optional('user_id', userId),
          ...optional(
            'detail',
            described ? `User requested to ${preference} marketing messages` : undefined,
          ),
          category,
          value: preference,
          timestamp:
            typeof input.timestamp === 'string'
              ? input.timestamp
              : numericTime(input.timestamp, context),
        },
      ],
    };
    return envelope(context, 'user_preferences', update);
  },
};
