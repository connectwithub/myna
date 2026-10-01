/**
 * Run hooks and progress. `onRunStateChange` fires for every run change this
 * process makes, followed by a progress call; between run changes, progress is
 * reported at most once per campaign per `progressIntervalMs`, with a last
 * call at the end of the interval so the final counters of a burst are seen.
 * Each progress call says whether the process paces from the bucket's
 * fallback (`degraded`), as the rate limiter last found it.
 */
import type { RecipientEvents, RunEvents } from '../internal/contracts.js';
import { callHook, type HookContext, reportError } from '../internal/hooks.js';
import type { CampaignStore } from '../store/store.js';
import type { CampaignCounters, RunState } from '../types.js';

type Timer = ReturnType<typeof setTimeout>;

/** What a {@link ProgressReporter} reads and calls. */
export interface ProgressReporterDeps {
  /** Where the counters are read. */
  readonly store: CampaignStore;
  /** The hooks and their time limit. */
  readonly hooks: HookContext;
  /** The shortest gap between two throttled calls for one campaign, in ms. */
  readonly intervalMs: number;
  /** Whether this process paces sends from the bucket's fallback; false when not given. */
  readonly degraded?: (() => boolean) | undefined;
}

/** Calls `onProgress`, throttled per campaign in this process. */
export class ProgressReporter {
  readonly #deps: ProgressReporterDeps;
  readonly #last = new Map<string, number>();
  readonly #timers = new Map<string, Timer>();
  #closed = false;

  constructor(deps: ProgressReporterDeps) {
    this.#deps = deps;
  }

  /** A recipient changed: call `onProgress` now if the interval allows, or once it ends. */
  async touch(campaignId: string): Promise<void> {
    if (!this.#deps.hooks.hooks.onProgress || this.#closed) return;
    const now = Date.now();
    const last = this.#last.get(campaignId);
    if (last === undefined || now - last >= this.#deps.intervalMs) {
      this.#clearTimer(campaignId);
      this.#last.set(campaignId, now);
      await this.#emit(campaignId);
      return;
    }
    if (this.#timers.has(campaignId)) return;
    const timer = setTimeout(
      () => {
        this.#timers.delete(campaignId);
        if (this.#closed) return;
        this.#last.set(campaignId, Date.now());
        void this.#emit(campaignId);
      },
      last + this.#deps.intervalMs - now,
    );
    timer.unref?.();
    this.#timers.set(campaignId, timer);
  }

  /** The run changed: call `onProgress` now, whatever the interval. */
  async force(campaignId: string, run: RunState): Promise<void> {
    if (!this.#deps.hooks.hooks.onProgress || this.#closed) return;
    this.#clearTimer(campaignId);
    this.#last.set(campaignId, Date.now());
    await this.#emit(campaignId, run);
  }

  /** Stop: pending calls are dropped. */
  close(): void {
    this.#closed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  #clearTimer(campaignId: string): void {
    const timer = this.#timers.get(campaignId);
    if (timer) clearTimeout(timer);
    this.#timers.delete(campaignId);
  }

  async #emit(campaignId: string, run?: RunState): Promise<void> {
    const { store, hooks } = this.#deps;
    let state: RunState;
    let counters: CampaignCounters;
    try {
      if (run) {
        state = run;
        const read = await store.getCounters(campaignId);
        if (!read) return;
        counters = read;
      } else {
        const campaign = await store.getCampaign(campaignId);
        if (!campaign) return;
        state = campaign.run;
        counters = campaign.counters;
      }
    } catch (error) {
      await reportError(hooks, { source: 'hook', hook: 'onProgress', campaignId, error });
      return;
    }
    await callHook(
      hooks,
      'onProgress',
      {
        campaignId,
        runAttempt: state.runAttempt,
        status: state.status,
        ...(state.total === undefined ? {} : { total: state.total }),
        counters,
        degraded: this.#deps.degraded?.() ?? false,
      },
      campaignId,
    );
  }
}

/** Run events: `onRunStateChange`, then a progress call. */
export function createRunEvents(hooks: HookContext, progress: ProgressReporter): RunEvents {
  return {
    async changed(campaignId, from, run) {
      await callHook(
        hooks,
        'onRunStateChange',
        { campaignId, from, to: run.status, run },
        campaignId,
      );
      await progress.force(campaignId, run);
    },
  };
}

/** Recipient events that also report progress after every change. */
export function withProgress(inner: RecipientEvents, progress: ProgressReporter): RecipientEvents {
  return {
    async changed(event) {
      await inner.changed(event);
      await progress.touch(event.campaign.id);
    },
    reserve: (input) => inner.reserve(input),
  };
}
