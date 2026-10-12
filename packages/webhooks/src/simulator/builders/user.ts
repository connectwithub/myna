import type { UserPreferencesUpdate } from '@mynakit/cloud-api';
import { type Builders, envelope, numericTime, optional, userIds } from './context.js';

/**
 * `user.preference`: a user stopped (default) or resumed marketing messages.
 * Meta sends the change's time as a number of Unix seconds and names the user
 * by phone number and business-scoped user id, on the item and in `contacts`,
 * the contact with a profile only for a username. With `waId: null` the user
 * is named by the user id alone, as Meta does when it cannot share the number.
 */
export const userBuilders: Builders<'user.preference'> = {
  'user.preference': (context, input) => {
    const { phone, userId, parentUserId } = userIds(context, {
      phone: input.waId,
      userId: input.userId,
      parentUserId: input.parentUserId,
    });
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
      contacts: [
        {
          ...optional(
            'profile',
            input.username === undefined ? undefined : { username: input.username },
          ),
          ...optional('wa_id', phone),
          ...optional('user_id', userId),
          ...optional('parent_user_id', parentUserId),
        },
      ],
      user_preferences: [
        {
          ...optional('wa_id', phone),
          ...optional('user_id', userId),
          ...optional('parent_user_id', parentUserId),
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
