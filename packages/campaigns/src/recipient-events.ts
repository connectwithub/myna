import type {
  RecipientChangeEvent,
  RecipientEvents,
  RecipientEventsFactory,
} from './internal/contracts.js';
import { callHook } from './internal/hooks.js';
import { counterDeltas } from './status.js';
import type { RecipientOutcomeEvent, RecipientState, SettleInput } from './types.js';

/**
 * What a change settles, if anything: `delivered` when it raises the
 * `delivered` counter (the first `delivered`, `read` or `deleted`), `failed`
 * when it raises `failed`, `skipped` when it raises `skipped`. A later `read`
 * or `deleted`, and every change to `unknown`, settle nothing. States only move
 * forward, so each recipient settles at most once per run attempt.
 */
export function settleOutcome(
  previous: RecipientState | null,
  next: RecipientState,
): SettleInput['outcome'] | undefined {
  const deltas = counterDeltas(previous === null ? null : { state: previous }, { state: next });
  if (deltas.delivered > 0) return 'delivered';
  if (deltas.failed > 0) return 'failed';
  if (deltas.skipped > 0) return 'skipped';
  return undefined;
}

/** The `onRecipientOutcome` event of a change. */
function outcomeEvent(event: RecipientChangeEvent): RecipientOutcomeEvent {
  const { campaign, record } = event;
  return {
    campaignId: campaign.id,
    ...(campaign.tenantId === undefined ? {} : { tenantId: campaign.tenantId }),
    runAttempt: record.runAttempt,
    recipientKey: record.key,
    previous: event.previous,
    state: record.state,
    source: event.source,
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
    ...(record.messageStatus === undefined ? {} : { messageStatus: record.messageStatus }),
    ...(event.decision === undefined ? {} : { decision: event.decision }),
    ...(event.error === undefined ? {} : { error: event.error }),
  };
}

/** The `settle` input of a change that settles `outcome`. */
function settleInput(event: RecipientChangeEvent, outcome: SettleInput['outcome']): SettleInput {
  const { campaign, record } = event;
  const pricing = event.pricing ?? record.pricing;
  return {
    campaignId: campaign.id,
    ...(campaign.tenantId === undefined ? {} : { tenantId: campaign.tenantId }),
    phoneNumberId: campaign.phoneNumberId,
    runAttempt: record.runAttempt,
    recipientKey: record.key,
    outcome,
    ...(record.messageId === undefined ? {} : { messageId: record.messageId }),
    ...(pricing === undefined ? {} : { pricing }),
  };
}

/**
 * The recipient hooks, each called through `callHook`, so a hook that throws,
 * rejects or outlives `hookTimeoutMs` is reported to `onError` and never fails
 * the run.
 *
 * - `changed` calls `onRecipientOutcome`, then `settle` when the change is the
 *   recipient's first `delivered` (charge, with the status's `pricing`, or else
 *   the record's last), `failed` or `skipped` (release). See {@link settleOutcome}.
 * - `reserve` calls the `reserve` hook and answers false only when the hook
 *   returned `false`: a throw, a timeout or no hook accepts the start.
 */
export const createRecipientEvents: RecipientEventsFactory = (deps): RecipientEvents => {
  const context = { hooks: deps.options.hooks, timeoutMs: deps.options.hookTimeoutMs };
  return {
    async changed(event) {
      const campaignId = event.campaign.id;
      await callHook(context, 'onRecipientOutcome', outcomeEvent(event), campaignId);
      const outcome = settleOutcome(event.previous, event.record.state);
      if (outcome !== undefined) {
        await callHook(context, 'settle', settleInput(event, outcome), campaignId);
      }
    },
    async reserve(input) {
      const result = await callHook(context, 'reserve', input, input.campaignId);
      return !(result.status === 'ok' && result.value === false);
    },
  };
};
