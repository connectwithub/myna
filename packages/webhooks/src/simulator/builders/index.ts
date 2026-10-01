import type { WebhookEventName } from '../../events/types.js';
import { accountBuilders } from './account.js';
import { changeBuilders } from './change.js';
import type { Builders } from './context.js';
import { errorBuilders } from './errors.js';
import { messageBuilders } from './messages.js';
import { phoneNumberBuilders } from './phone-number.js';
import { statusBuilders } from './statuses.js';
import { templateBuilders } from './templates.js';
import { userBuilders } from './user.js';

export type { BuildContext, Builder } from './context.js';
export { SERVICE_PRICING } from './statuses.js';

/** The payload builder of every event name. */
export const BUILDERS: Builders<WebhookEventName> = {
  ...messageBuilders,
  ...statusBuilders,
  ...errorBuilders,
  ...templateBuilders,
  ...accountBuilders,
  ...phoneNumberBuilders,
  ...changeBuilders,
  ...userBuilders,
};
