/**
 * The simplest working parts behind the contracts: a send step that claims,
 * sends and records `sent`, or `unknown` on any error; a limiter that never
 * waits; and recipient events that only call `onRecipientOutcome` and
 * `reserve`. They let the runner run end to end without the full sender.
 */

import type { JobResult } from '../queue/queue.js';
import type { CampaignStore } from '../store/store.js';
import {
  type RateLimiter,
  type RecipientEvents,
  type RecipientEventsFactory,
  type SendStepFactory,
  sendTemplateInput,
} from './contracts.js';
import { callHook } from './hooks.js';

const DONE: JobResult = Object.freeze({ kind: 'done' });

/** A limiter that grants every take at once and ignores blocks. */
export const unlimitedLimiter: RateLimiter = Object.freeze({
  take: async () => ({ granted: true, waitMs: 0, degraded: false }),
  block: async () => {},
});

/**
 * A send step with no retries and no pacing: read the run, claim, send, and
 * record `sent`; any error records `unknown`. A recipient found `sending` is
 * recorded `unknown` without a request.
 */
export const createBasicSendStep: SendStepFactory = (deps) => ({
  async send(input) {
    const check = await input.checkRun();
    if (!check.proceed) return check.result;
    const { job, campaign } = input;
    const ref = { campaignId: job.campaignId, runAttempt: job.runAttempt, key: job.recipientKey };

    const claim = await input.claim();
    if (claim.outcome === 'missing' || claim.outcome === 'done') return DONE;

    const record = async (
      update: Omit<
        Parameters<CampaignStore['updateRecipient']>[0],
        'campaignId' | 'runAttempt' | 'key'
      >,
      error?: unknown,
    ): Promise<void> => {
      const change = await deps.store.updateRecipient({ ...ref, ...update });
      if (!change) return;
      await deps.recipients.changed({
        campaign,
        previous: change.previous,
        record: change.record,
        source: 'send',
        ...(error === undefined ? {} : { error }),
      });
      if (change.completed) await deps.runs.changed(campaign.id, 'running', change.completed);
    };

    if (claim.outcome === 'in-flight') {
      await record({
        state: 'unknown',
        reason: 'found_sending',
        from: ['sending'],
        claimedAt: claim.record.claimedAt,
      });
      return DONE;
    }

    let sent: Awaited<ReturnType<typeof input.client.messages.sendTemplate>>;
    try {
      sent = await input.client.messages.sendTemplate(sendTemplateInput(campaign, job));
    } catch (error) {
      await record({ state: 'unknown', reason: 'delivery_unknown', from: ['sending'] }, error);
      return DONE;
    }
    await record({ state: 'sent', messageId: sent.id, messageStatus: sent.messageStatus });
    return DONE;
  },
});

/**
 * Recipient events that call `onRecipientOutcome` for every change and ask
 * `reserve` on start. No `settle`.
 */
export const createBasicRecipientEvents: RecipientEventsFactory = (deps): RecipientEvents => {
  const context = { hooks: deps.options.hooks, timeoutMs: deps.options.hookTimeoutMs };
  return {
    async changed(event) {
      const { campaign, record } = event;
      await callHook(
        context,
        'onRecipientOutcome',
        {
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
        },
        campaign.id,
      );
    },
    async reserve(input) {
      const result = await callHook(context, 'reserve', input, input.campaignId);
      return !(result.status === 'ok' && result.value === false);
    },
  };
};
