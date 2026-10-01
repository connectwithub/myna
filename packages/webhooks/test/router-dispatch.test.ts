import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeSignature,
  type DedupeStore,
  type MessageEvent,
  type WebhookErrorContext,
  type WebhookEvent,
  type WebhookRequest,
  type WebhookResponse,
  WebhookRouter,
  type WebhookRouterOptions,
} from '../src/index.js';

const SECRET = 'test-app-secret';
const USER = '15550001111';
const METADATA = { display_phone_number: '15550000000', phone_number_id: '100000000000001' };

function envelope(changes: ReadonlyArray<unknown>) {
  return { object: 'whatsapp_business_account', entry: [{ id: '200000000000001', changes }] };
}

function messages(value: Record<string, unknown>) {
  return {
    field: 'messages',
    value: { messaging_product: 'whatsapp', metadata: METADATA, ...value },
  };
}

function text(id: string) {
  return { from: USER, id, timestamp: '1790000000', type: 'text', text: { body: 'Hello' } };
}

function status(id: string, value: string) {
  return { id, status: value, timestamp: '1790000001', recipient_id: USER };
}

function post(payload: unknown): WebhookRequest {
  const rawBody = new TextEncoder().encode(JSON.stringify(payload));
  return {
    method: 'POST',
    headers: { 'x-hub-signature-256': computeSignature(rawBody, SECRET) },
    rawBody,
  };
}

function setup(options: Partial<WebhookRouterOptions> = {}) {
  const errors: Array<{ error: unknown; context: WebhookErrorContext }> = [];
  const router = new WebhookRouter({
    appSecret: SECRET,
    verifyToken: 'test-verify-token',
    onError: (error, context) => {
      errors.push({ error, context });
    },
    ...options,
  });
  return { router, errors };
}

/** A store that records the keys it is asked to claim. */
function spyStore(): DedupeStore & { claimed: string[] } {
  const keys = new Set<string>();
  const claimed: string[] = [];
  return {
    claimed,
    claim: async (key) => {
      claimed.push(key);
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
    release: async (key) => {
      keys.delete(key);
    },
  };
}

/** Two texts and a status: three events with keys. */
const THREE = envelope([
  messages({
    messages: [text('wamid.1'), text('wamid.2')],
    statuses: [status('wamid.out', 'delivered')],
  }),
]);
const THREE_KEYS = ['message:wamid.1', 'message:wamid.2', 'status:wamid.out:delivered'];

/** A label for an event: the message id, or the name and key. */
function label(event: WebhookEvent): string {
  return event.name.startsWith('message.') ? (event as MessageEvent).messageId : `${event.name}`;
}

describe('dispatch order', () => {
  it('starts handlers in document order and lets each finish before the next starts', async () => {
    const { router } = setup();
    const marks: string[] = [];
    router.on('*', async (event) => {
      marks.push(`start ${label(event)}`);
      if (label(event) === 'wamid.1') await new Promise((resolve) => setTimeout(resolve, 20));
      marks.push(`end ${label(event)}`);
    });
    const payload = envelope([
      messages({
        messages: [text('wamid.1'), text('wamid.2')],
        statuses: [status('wamid.out', 'sent'), status('wamid.out', 'delivered')],
        errors: [{ code: 131000 }],
      }),
    ]);
    expect((await router.handle(post(payload))).status).toBe(200);
    expect(marks).toEqual([
      'start wamid.1',
      'end wamid.1',
      'start wamid.2',
      'end wamid.2',
      'start status.sent',
      'end status.sent',
      'start status.delivered',
      'end status.delivered',
      'start platform.error',
      'end platform.error',
    ]);
  });
});

describe("dispatch: 'await'", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers once the handlers finish within the budget', async () => {
    const { router, errors } = setup({ dispatchBudgetMs: 50 });
    const done: string[] = [];
    router.on('message.text', async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      done.push(event.messageId);
    });
    let response: WebhookResponse | undefined;
    void router.handle(post(THREE)).then((answer) => {
      response = answer;
    });
    await vi.advanceTimersByTimeAsync(39);
    expect(response).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(response?.status).toBe(200);
    expect(done).toEqual(['wamid.1', 'wamid.2']);
    expect(errors).toEqual([]);
  });

  it('answers 200 when the budget runs out, aborts the call in flight and dispatches the rest afterwards', async () => {
    const store = spyStore();
    const { router, errors } = setup({ dispatchBudgetMs: 50, dedupe: store });
    let stuck: AbortSignal | undefined;
    const later: Array<{ name: string; aborted: boolean }> = [];
    router.on('*', (event, { signal }) => {
      if (label(event) === 'wamid.1') {
        stuck = signal;
        return new Promise(() => {});
      }
      later.push({ name: label(event), aborted: signal.aborted });
      return undefined;
    });
    let response: WebhookResponse | undefined;
    void router.handle(post(THREE)).then((answer) => {
      response = answer;
    });
    await vi.advanceTimersByTimeAsync(49);
    expect(response).toBeUndefined();
    expect(stuck?.aborted).toBe(false);
    expect(store.claimed).toEqual(THREE_KEYS);

    await vi.advanceTimersByTimeAsync(1);
    expect(response).toEqual({ status: 200, headers: {}, body: '' });
    expect(stuck?.aborted).toBe(true);
    expect(stuck?.reason).toBeInstanceOf(DOMException);
    expect(stuck?.reason).toMatchObject({ name: 'TimeoutError' });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error).toBe(stuck?.reason);
    expect(errors[0]?.context.phase).toBe('timeout');
    expect(errors[0]?.context.event).toMatchObject({
      name: 'message.text',
      key: 'message:wamid.1',
    });

    await vi.waitFor(() => {
      expect(later).toEqual([
        { name: 'wamid.2', aborted: false },
        { name: 'status.delivered', aborted: false },
      ]);
    });
  });

  it('reports a cut-off handler once, as a timeout, whatever it later rejects with', async () => {
    const { router, errors } = setup({ dispatchBudgetMs: 50 });
    const failure = new Error('failed after the budget');
    router.on(
      'message.text',
      (event, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            if (event.messageId === 'wamid.1') reject(signal.reason);
            else setTimeout(() => reject(failure), 10);
          });
        }),
    );
    void router.handle(post(envelope([messages({ messages: [text('wamid.1')] })])));
    await vi.advanceTimersByTimeAsync(50);
    void router.handle(post(envelope([messages({ messages: [text('wamid.2')] })])));
    await vi.advanceTimersByTimeAsync(70);
    expect(errors.map(({ context }) => context.phase)).toEqual(['timeout', 'timeout']);
    expect(errors.map(({ error }) => error)).not.toContain(failure);
  });

  it('reports a handler that passed its signal to a timer once, as a timeout', async () => {
    const { router, errors } = setup({ dispatchBudgetMs: 50 });
    let settled: unknown;
    router.on('message.text', async (_event, { signal }) => {
      try {
        await sleep(10_000, undefined, { signal });
      } catch (error) {
        settled = error;
        throw error;
      }
    });
    const response = router.handle(post(envelope([messages({ messages: [text('wamid.1')] })])));
    await vi.advanceTimersByTimeAsync(50);
    expect((await response).status).toBe(200);
    await vi.waitFor(() => expect(settled).toBeDefined());
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toMatchObject({ name: 'AbortError' });
    expect(errors.map(({ context }) => context.phase)).toEqual(['timeout']);
    expect(errors[0]?.context.event).toMatchObject({ key: 'message:wamid.1' });
  });

  it('claims every key before it answers, even with no handler registered', async () => {
    const store = spyStore();
    const { router } = setup({ dedupe: store });
    expect((await router.handle(post(THREE))).status).toBe(200);
    expect(store.claimed).toEqual(THREE_KEYS);
  });
});

describe("dispatch: 'background'", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers 200 before the handlers run, after claiming every key, and runs them to completion', async () => {
    const store = spyStore();
    const { router, errors } = setup({ dispatch: 'background', dedupe: store });
    const marks: string[] = [];
    let release: (() => void) | undefined;
    router.on('message.text', async (event) => {
      marks.push(`start ${event.messageId}`);
      if (event.messageId === 'wamid.1') {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      marks.push(`end ${event.messageId}`);
    });
    router.on('status', () => {
      throw new Error('status handler failed');
    });

    const response = await router.handle(post(THREE));
    expect(response.status).toBe(200);
    expect(store.claimed).toEqual(THREE_KEYS);
    expect(marks).toEqual([]);

    await vi.advanceTimersByTimeAsync(0);
    expect(marks).toEqual(['start wamid.1']);
    release?.();
    await vi.waitFor(() => {
      expect(marks).toEqual(['start wamid.1', 'end wamid.1', 'start wamid.2', 'end wamid.2']);
    });
    await vi.waitFor(() => {
      expect(errors.map(({ context }) => context.phase)).toEqual(['handler']);
    });
  });

  it('answers 503 before any handler when the store fails and dedupe fails closed', async () => {
    const { router } = setup({
      dispatch: 'background',
      dedupeFailure: 'closed',
      dedupe: {
        claim: async () => {
          throw new Error('store down');
        },
        release: async () => {},
      },
    });
    const handler = vi.fn();
    router.on('*', handler);
    expect((await router.handle(post(THREE))).status).toBe(503);
    await vi.runAllTimersAsync();
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('dispatch performance', () => {
  it("answers a batch of 1 000 statuses, Meta's maximum, in under 250 ms", async () => {
    const durations: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const statuses = Array.from({ length: 1000 }, (_, index) =>
        status(`wamid.perf.${run}.${index}`, 'delivered'),
      );
      const { router } = setup();
      let count = 0;
      router.on('status.delivered', () => {
        count += 1;
      });
      const request = post(envelope([messages({ statuses })]));
      const started = performance.now();
      const response = await router.handle(request);
      durations.push(performance.now() - started);
      expect(response.status).toBe(200);
      expect(count).toBe(1000);
    }
    durations.sort((a, b) => a - b);
    expect(durations[2]).toBeLessThan(250);
  });
});

describe('WebhookRouter.dispatch', () => {
  it('makes the same handler calls that handle() makes for the signed bytes', async () => {
    const payload = envelope([
      messages({
        messages: [text('wamid.1'), text('wamid.1')],
        statuses: [status('wamid.out', 'read')],
        errors: [{ code: 131000 }],
      }),
      { field: 'flows', value: { event: 'FLOW_STATUS_CHANGE' } },
    ]);
    const record = (router: WebhookRouter) => {
      const calls: Array<[string, string | undefined]> = [];
      router.on('*', (event) => {
        calls.push([event.name, event.key]);
      });
      return calls;
    };
    const viaHandle = setup().router;
    const viaDispatch = setup().router;
    const handled = record(viaHandle);
    const dispatched = record(viaDispatch);
    await viaHandle.handle(post(payload));
    await viaDispatch.dispatch(payload);
    expect(dispatched).toEqual(handled);
    expect(dispatched.map(([name]) => name)).toEqual([
      'message.text',
      'status.read',
      'platform.error',
      'change.unknown',
    ]);
  });

  it('resolves the counts of events, dispatches, duplicates, handler errors and issues', async () => {
    const { router, errors } = setup();
    router.on('status', () => {
      throw new Error('status handler failed');
    });
    const { id: _dropped, ...withoutId } = text('wamid.bad');
    const payload = envelope([
      messages({
        messages: [text('wamid.1'), withoutId, text('wamid.1')],
        statuses: [status('wamid.out', 'read'), status('wamid.out', 'delivered')],
        errors: [{ code: 131000 }],
      }),
    ]);
    const result = await router.dispatch(payload);
    expect(result).toEqual({
      events: 5,
      dispatched: 4,
      duplicates: 1,
      handlerErrors: 2,
      issues: [
        {
          path: ['entry', 0, 'changes', 0, 'value', 'messages', 1, 'id'],
          message: expect.any(String),
        },
      ],
    });
    expect(errors.map(({ context }) => context.phase)).toEqual(['parse', 'handler', 'handler']);
  });

  it('deduplicates against the store handle() claimed in', async () => {
    const store = spyStore();
    const { router } = setup({ dedupe: store });
    const handler = vi.fn();
    router.on('*', handler);
    await router.handle(post(THREE));
    const result = await router.dispatch(THREE);
    expect(handler).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ events: 3, dispatched: 0, duplicates: 3 });

    const worker = setup({ dedupe: store }).router;
    const late = vi.fn();
    worker.on('*', late);
    expect(await worker.dispatch(THREE)).toMatchObject({ dispatched: 0, duplicates: 3 });
    expect(late).not.toHaveBeenCalled();
  });

  it('waits for slow handlers, with no time budget', async () => {
    const { router, errors } = setup({ dispatchBudgetMs: 0 });
    const done: string[] = [];
    router.on('message.text', async (event, { signal }) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      done.push(`${event.messageId} ${signal.aborted}`);
    });
    await router.dispatch(THREE);
    expect(done).toEqual(['wamid.1 false', 'wamid.2 false']);
    expect(errors).toEqual([]);
  });

  it('rejects with the store error and runs no handler when the store fails and dedupe fails closed', async () => {
    const failure = new Error('store down');
    const released: string[] = [];
    let calls = 0;
    const { router } = setup({
      dedupeFailure: 'closed',
      dedupe: {
        claim: async () => {
          calls += 1;
          if (calls === 2) throw failure;
          return true;
        },
        release: async (key) => {
          released.push(key);
        },
      },
    });
    const handler = vi.fn();
    router.on('*', handler);
    await expect(router.dispatch(THREE)).rejects.toBe(failure);
    expect(handler).not.toHaveBeenCalled();
    expect(released).toEqual(['message:wamid.1']);
  });

  it('reports a payload that is not a webhook body and dispatches nothing', async () => {
    const { router, errors } = setup();
    const result = await router.dispatch('{"object":"whatsapp_business_account"}');
    expect(result).toMatchObject({ events: 0, dispatched: 0, duplicates: 0, handlerErrors: 0 });
    expect(result.issues).toHaveLength(1);
    expect(errors.map(({ context }) => context.phase)).toEqual(['parse']);
  });
});
