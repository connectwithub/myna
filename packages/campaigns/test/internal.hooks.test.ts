import { describe, expect, it, vi } from 'vitest';
import type { CampaignErrorEvent, CampaignHooks } from '../src/index.js';
import { callHook, reportError } from '../src/internal/hooks.js';

const progress = {
  campaignId: 'c1',
  runAttempt: 1,
  status: 'running' as const,
  counters: { queued: 0, sent: 0, delivered: 0, read: 0, failed: 0, unknown: 0, skipped: 0 },
  degraded: false,
};

function context(hooks: CampaignHooks, timeoutMs = 50) {
  return { hooks, timeoutMs };
}

describe('callHook', () => {
  it('reports a hook that is not configured as missing', async () => {
    expect(await callHook(context({}), 'onProgress', progress)).toEqual({ status: 'missing' });
  });

  it('returns what the hook returned', async () => {
    const reserve = vi.fn(async () => false);
    const input = { campaignId: 'c1', phoneNumberId: '1', runAttempt: 1, count: 3 };
    expect(await callHook(context({ reserve }), 'reserve', input)).toEqual({
      status: 'ok',
      value: false,
    });
    expect(reserve).toHaveBeenCalledWith(input);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('sync');
      },
    ],
    [
      'rejects',
      async () => {
        throw new Error('async');
      },
    ],
    ['never settles', () => new Promise<void>(() => {})],
  ])('reports a hook that %s to onError and never throws', async (_, onProgress) => {
    const errors: CampaignErrorEvent[] = [];
    const result = await callHook(
      context({ onProgress, onError: (event) => void errors.push(event) }),
      'onProgress',
      progress,
      'c1',
    );
    expect(result).toEqual({ status: 'failed' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ source: 'hook', hook: 'onProgress', campaignId: 'c1' });
    expect(errors[0]?.error).toBeInstanceOf(Error);
  });

  it('names the time limit when a hook times out', async () => {
    const errors: CampaignErrorEvent[] = [];
    await callHook(
      context(
        { settle: () => new Promise<void>(() => {}), onError: (e) => void errors.push(e) },
        20,
      ),
      'settle',
      {
        campaignId: 'c1',
        phoneNumberId: '1',
        runAttempt: 1,
        recipientKey: 'r1',
        outcome: 'skipped',
      },
    );
    expect(errors[0]?.error).toMatchObject({
      message: expect.stringMatching(/settle hook did not settle within 20 ms/),
    });
  });

  it('survives an onError that throws or hangs', async () => {
    const failing = () => {
      throw new Error('hook');
    };
    for (const onError of [
      () => {
        throw new Error('onError');
      },
      () => new Promise<void>(() => {}),
    ]) {
      expect(
        await callHook(context({ onProgress: failing, onError }, 20), 'onProgress', progress),
      ).toEqual({
        status: 'failed',
      });
    }
  });
});

describe('reportError', () => {
  it('passes the event to onError, and does nothing without one', async () => {
    const onError = vi.fn();
    const event: CampaignErrorEvent = { source: 'bucket', error: new Error('down') };
    await reportError(context({ onError }), event);
    expect(onError).toHaveBeenCalledWith(event);
    await expect(reportError(context({}), event)).resolves.toBeUndefined();
  });
});
