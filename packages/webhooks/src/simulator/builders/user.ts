import type { UserPreferencesUpdate } from '@mynakit/cloud-api';
import { type Builders, envelope, numericTime, optional } from './context.js';

/**
 * `user.preference`: a user stopped (default) or resumed marketing messages.
 * Meta sends the change's time as a number of Unix seconds and names the user
 * in `contacts` by `wa_id` only.
 */
export const userBuilders: Builders<'user.preference'> = {
  'user.preference': (context, input) => {
    const waId = input.waId ?? context.user;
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
      contacts: [{ wa_id: waId }],
      user_preferences: [
        {
          wa_id: waId,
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
