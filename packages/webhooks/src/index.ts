/**
 * WhatsApp Cloud API webhooks: a framework-free router that answers Meta's
 * handshake, verifies signed POSTs over the raw bytes, splits every payload into
 * typed events, drops redeliveries per event and dispatches to handlers, with
 * adapters for Node `http` and fetch-style runtimes.
 *
 * The webhook simulator is in `@mynakit/webhooks/simulator`.
 *
 * @module index
 */
export { toFetchHandler } from './adapters/fetch.js';
export { toNodeListener } from './adapters/node.js';
export { MemoryDedupeStore } from './dedupe/memory.js';
export type { DedupeStore, MemoryDedupeStoreOptions } from './dedupe/store.js';
export { WEBHOOK_DEFAULTS } from './defaults.js';
export {
  type IdentityChange,
  identifyUser,
  sendTargetOf,
  type UserIdentity,
} from './events/identity.js';
export { WEBHOOK_EVENT_NAMES } from './events/names.js';
export { toWebhookEvents } from './events/split.js';
export type {
  AccountUpdateEvent,
  ClassifiedWebhookError,
  EventBase,
  EventFor,
  EventGroup,
  EventSelector,
  MessageEvent,
  MessageEventKind,
  PhoneNumberNameEvent,
  PhoneNumberQualityEvent,
  PhoneNumberUsernameEvent,
  PlatformErrorEvent,
  StatusEvent,
  StatusEventKind,
  TemplateCategoryEvent,
  TemplateQualityEvent,
  TemplateStatusEvent,
  UnknownChangeEvent,
  UserPreferenceEvent,
  WebhookEvent,
  WebhookEventName,
  WebhookEventsResult,
} from './events/types.js';
export { WebhookSignatureError } from './router/errors.js';
export { WebhookRouter } from './router/router.js';
export type {
  DispatchMode,
  DispatchResult,
  ErrorPhase,
  HandlerContext,
  WebhookErrorContext,
  WebhookHandler,
  WebhookRequest,
  WebhookResponse,
  WebhookRouterOptions,
} from './router/types.js';
export {
  computeSignature,
  type SignatureCheck,
  type SignatureFailureReason,
  verifySignature,
} from './signature.js';
export { isTerminalStatus, nextStatus } from './status.js';
