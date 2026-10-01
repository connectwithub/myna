import { MynaError } from '@mynakit/cloud-api';
import type { CampaignErrorEvent, CampaignHooks } from '../types.js';

/** The hooks {@link callHook} calls. `onError` is called through {@link reportError}. */
export type HookName = NonNullable<CampaignErrorEvent['hook']>;

/** The argument of a hook. */
export type HookInput<N extends HookName> = Parameters<NonNullable<CampaignHooks[N]>>[0];

/** What a hook call came to. */
export type HookResult<N extends HookName> =
  | {
      /** The hook is not configured. */
      readonly status: 'missing';
    }
  | {
      /** The hook returned (or resolved) in time. */
      readonly status: 'ok';
      /** What it returned. */
      readonly value: Awaited<ReturnType<NonNullable<CampaignHooks[N]>>>;
    }
  | {
      /** The hook threw, rejected or timed out; `onError` was told. */
      readonly status: 'failed';
    };

/** Where a hook call happens: the hooks, their time limit, and the campaign for error reports. */
export interface HookContext {
  /** The configured hooks. */
  readonly hooks: CampaignHooks;
  /** How long a hook may take, in ms. */
  readonly timeoutMs: number;
}

/**
 * Call a hook, waiting at most `timeoutMs`. It never throws: a throw, a
 * rejection or a timeout is reported to `onError` (with the hook's name and the
 * campaign) and the call returns `failed`. A hook that times out keeps running;
 * its result is ignored.
 */
export async function callHook<N extends HookName>(
  context: HookContext,
  name: N,
  input: HookInput<N>,
  campaignId?: string,
): Promise<HookResult<N>> {
  const hook = context.hooks[name] as ((arg: HookInput<N>) => unknown) | undefined;
  if (!hook) return { status: 'missing' };
  try {
    const value = await withTimeout(
      Promise.resolve().then(() => hook(input)),
      context.timeoutMs,
      () =>
        new MynaError(`The ${name} hook did not settle within ${context.timeoutMs} ms`, {
          retryable: false,
        }),
    );
    return { status: 'ok', value: value as Awaited<ReturnType<NonNullable<CampaignHooks[N]>>> };
  } catch (error) {
    await reportError(context, {
      source: 'hook',
      hook: name,
      ...(campaignId === undefined ? {} : { campaignId }),
      error,
    });
    return { status: 'failed' };
  }
}

/**
 * Tell `onError` about a problem, waiting at most `timeoutMs`. It never throws:
 * an `onError` that throws, rejects or hangs is ignored.
 */
export async function reportError(context: HookContext, event: CampaignErrorEvent): Promise<void> {
  const onError = context.hooks.onError;
  if (!onError) return;
  try {
    await withTimeout(
      Promise.resolve().then(() => onError(event)),
      context.timeoutMs,
      () => new Error('onError timed out'),
    );
  } catch {
    // onError is the last resort; nothing is left to tell.
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
