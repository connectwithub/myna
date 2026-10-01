import type { FakeRoute } from '../state.js';

/**
 * Media routes: upload to `/{phone-number-id}/media`, read and delete by media id,
 * and the download URL a read hands out. Uploads live in `state.media`.
 */
export const mediaRoutes: ReadonlyArray<FakeRoute> = [];
