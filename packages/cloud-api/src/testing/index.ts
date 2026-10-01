/**
 * A fake Graph API for tests: an HTTP server on 127.0.0.1 that speaks Meta's
 * wire format for every endpoint `@mynakit/cloud-api` uses, keeps what it was
 * sent, and fails on request.
 *
 * @module testing
 */
export {
  type FakeFailure,
  type FakeGraphApi,
  type FakeGraphApiOptions,
  type RecordedRequest,
  startFakeGraphApi,
} from './fake-graph-api.js';
export type { AcceptedMessage, FakeStoredMedia, FakeStoredTemplate } from './state.js';
