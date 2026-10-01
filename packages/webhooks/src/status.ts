/**
 * The forward-only status reducer. It lives in `@mynakit/cloud-api`, next to the
 * status schema, so packages that fold statuses without the router share it.
 */
export { isTerminalStatus, nextStatus } from '@mynakit/cloud-api';
