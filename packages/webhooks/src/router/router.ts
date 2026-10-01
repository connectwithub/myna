import type { EventFor, EventSelector } from '../events/types.js';
import type {
  DispatchResult,
  WebhookHandler,
  WebhookRequest,
  WebhookResponse,
  WebhookRouterOptions,
} from './types.js';

/**
 * A framework-free webhook endpoint. It answers Meta's verification handshake,
 * checks the signature of every POST over the raw bytes, splits the payload into
 * typed events, claims each event's key so redeliveries are dropped, and
 * dispatches to the handlers registered with {@link WebhookRouter.on}, in
 * document order. Once the signature is valid the answer is 200, whatever the
 * handlers do; their errors go to `onError`.
 */
export class WebhookRouter {
  /** The largest body `handle()` accepts, in bytes. Adapters stop reading past it. */
  readonly maxBodyBytes: number;

  constructor(_options: WebhookRouterOptions) {
    throw new Error('not implemented');
  }

  /**
   * Register a handler for an event name, a group such as `'status'`, or `'*'`.
   * Handlers run in registration order. Returns a function that removes this
   * handler.
   */
  on<S extends EventSelector>(_selector: S, _handler: WebhookHandler<EventFor<S>>): () => void {
    throw new Error('not implemented');
  }

  /**
   * Answer one HTTP request: the handshake for a GET, verification and dispatch
   * for a POST. Never rejects; problems become a status code and an `onError`
   * call.
   */
  handle(_request: WebhookRequest): Promise<WebhookResponse> {
    throw new Error('not implemented');
  }

  /**
   * Split, deduplicate and dispatch a payload that was already verified and
   * parsed, for example in a queue worker. There is no signature check and no
   * time budget.
   */
  dispatch(_payload: unknown): Promise<DispatchResult> {
    throw new Error('not implemented');
  }
}
