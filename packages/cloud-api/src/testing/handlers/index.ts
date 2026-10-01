import type { FakeRoute } from '../state.js';
import { mediaRoutes } from './media.js';
import { messageRoutes } from './messages.js';
import { phoneNumberRoutes } from './phone-number.js';
import { templateRoutes } from './templates.js';

/** Every route the fake serves, one list per resource module. */
export const HANDLER_ROUTES: ReadonlyArray<FakeRoute> = [
  ...messageRoutes,
  ...mediaRoutes,
  ...templateRoutes,
  ...phoneNumberRoutes,
];
