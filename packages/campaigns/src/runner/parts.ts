/**
 * The parts the runner is assembled from: the send step, the rate limiter, the
 * recipient events and the classifier for `failed` statuses. Swapping a part
 * here changes every runner; the runner itself only calls the contracts.
 */
import {
  createBasicRecipientEvents,
  createBasicSendStep,
  unlimitedLimiter,
} from '../internal/basic-send.js';
import type {
  RateLimiterFactory,
  RecipientEventsFactory,
  SendStepFactory,
} from '../internal/contracts.js';
import type { ClassifyOutcomeOptions, OutcomeDecision } from '../types.js';

/** What a runner is assembled from. */
export interface RunnerParts {
  /** Builds the step that takes a token, claims, sends and records one recipient. */
  readonly sendStep: SendStepFactory;
  /** Builds the pacing of sends from the runner's bucket. */
  readonly limiter: RateLimiterFactory;
  /** Builds the recipient hooks: outcome, `reserve` and `settle`. */
  readonly recipientEvents: RecipientEventsFactory;
  /**
   * Decides what the error of a `failed` status means. When it answers
   * `halt-run`, the run halts. Without it, a `failed` status only fails its
   * recipient.
   */
  readonly classify?:
    | ((error: unknown, options: ClassifyOutcomeOptions) => OutcomeDecision)
    | undefined;
}

/** The parts every runner uses. */
export const RUNNER_PARTS: RunnerParts = Object.freeze({
  sendStep: createBasicSendStep,
  limiter: () => unlimitedLimiter,
  recipientEvents: createBasicRecipientEvents,
});
