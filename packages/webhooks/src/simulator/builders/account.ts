import type { AccountUpdate } from '@mynakit/cloud-api';
import { type Builders, envelope, numericTime } from './context.js';

const ONE_WEEK_SECONDS = 7 * 86_400;

/**
 * `account.update`. The default is an `ACCOUNT_RESTRICTION` that stops
 * business-initiated messaging for a week, with Meta's `restriction_info`;
 * another `event` is sent on its own.
 */
export const accountBuilders: Builders<'account.update'> = {
  'account.update': (context, input) => {
    const time = numericTime(input.time, context);
    const event = input.event ?? 'ACCOUNT_RESTRICTION';
    const update: AccountUpdate =
      event === 'ACCOUNT_RESTRICTION'
        ? {
            event,
            restriction_info: [
              {
                restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING',
                expiration: time + ONE_WEEK_SECONDS,
              },
            ],
          }
        : { event };
    return envelope(context, 'account_update', update, time);
  },
};
