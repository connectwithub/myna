import type { FakeRoute } from '../state.js';

/**
 * Phone number routes: read `/{phone-number-id}`, and read and update its
 * `whatsapp_business_profile`. Records live in `state.phoneNumber` and
 * `state.businessProfile`.
 */
export const phoneNumberRoutes: ReadonlyArray<FakeRoute> = [];
