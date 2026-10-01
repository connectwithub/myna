import { MynaError } from '@mynakit/cloud-api';
import type { SignatureFailureReason } from '../signature.js';

const MESSAGES: Readonly<Record<SignatureFailureReason, string>> = {
  missing: 'The webhook request has no X-Hub-Signature-256 header',
  malformed: 'The X-Hub-Signature-256 header is not sha256= followed by 64 hex digits',
  mismatch: 'The X-Hub-Signature-256 header does not match the body for any configured app secret',
};

/**
 * A webhook POST failed the signature check and was answered with 401. It
 * carries only the reason: never the body, the header or a secret.
 */
export class WebhookSignatureError extends MynaError {
  /** Why the signature was refused. */
  readonly reason: SignatureFailureReason;

  constructor(reason: SignatureFailureReason) {
    super(MESSAGES[reason], { retryable: false });
    this.reason = reason;
  }
}
