import { MynaError, type Pricing, type WebhookPayload } from '@mynakit/cloud-api';
import type { AcceptedMessage, FakeGraphApi, FakeStoredTemplate } from '@mynakit/cloud-api/testing';
import { SERVICE_PRICING } from './builders/index.js';
import type { WebhookSimulator } from './simulator.js';
import type {
  DeliveryResult,
  DeliveryTarget,
  StatusLoop,
  StatusLoopOptions,
  StatusPlan,
  StatusStep,
} from './types.js';

/** The statuses a send goes through when no plan is given. */
const DEFAULT_PLAN: StatusPlan = ['sent', 'delivered', 'read'];

/** How often `start()` flushes when no interval is given, in milliseconds. */
const DEFAULT_INTERVAL_MS = 250;

/** What the statuses of one send echo from it. */
interface SendFacts {
  /** The send's `to` without a leading `+`, or `null` for a send to a `recipient`. */
  readonly recipientId: string | null;
  /** The send's `recipient`: the business-scoped user id it was sent to. */
  readonly recipientUserId: string | undefined;
  /** The send's `biz_opaque_callback_data`. */
  readonly callbackData: string | undefined;
  /** What `sent` and `delivered` report. */
  readonly pricing: Pricing;
}

/**
 * The status loop behind `WebhookSimulator.loop()`.
 *
 * Each flush reads the sends the fake accepted since the last one (starting
 * over when `accepted` was reset), builds every send's plan, and delivers the
 * statuses round by round: every send's first status, then every send's second,
 * and so on, so the statuses of one message arrive in plan order (or reverse
 * plan order). Statuses of one message are one second apart, counted from the
 * simulator's clock at the flush. A status whose delivery throws stays queued
 * for the next flush.
 */
export function createStatusLoop(
  simulator: WebhookSimulator,
  graph: Pick<FakeGraphApi, 'accepted' | 'templates'>,
  target: DeliveryTarget,
  options: StatusLoopOptions,
  now: () => Date,
): StatusLoop {
  let cursor = 0;
  let lastSeen: string | undefined;
  const pending: WebhookPayload[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let failure: { readonly error: unknown } | undefined;

  /** Queue the statuses of every send accepted since the last call. */
  const collect = (): void => {
    const accepted = graph.accepted;
    if (cursor > accepted.length || (cursor > 0 && accepted[cursor - 1]?.id !== lastSeen)) {
      cursor = 0;
    }
    const fresh = accepted.slice(cursor);
    cursor = accepted.length;
    lastSeen = accepted[cursor - 1]?.id;
    if (fresh.length === 0) return;

    const base = Math.floor(now().getTime() / 1000);
    const perSend = fresh.map((message) => {
      const plan = typeof options.plan === 'function' ? options.plan(message) : options.plan;
      const facts = sendFacts(message, graph.templates);
      const payloads = (plan ?? DEFAULT_PLAN).map((step, index) =>
        statusPayload(simulator, message, facts, step, base + index),
      );
      return options.order === 'reverse' ? payloads.reverse() : payloads;
    });
    const rounds = Math.max(...perSend.map((payloads) => payloads.length));
    for (let round = 0; round < rounds; round += 1) {
      for (const payloads of perSend) {
        const payload = payloads[round];
        if (payload !== undefined) pending.push(payload);
      }
    }
  };

  const deliverPending = async (): Promise<DeliveryResult[]> => {
    collect();
    const results: DeliveryResult[] = [];
    if (options.batch === true) {
      if (pending.length > 0) {
        results.push(await simulator.deliver(target, simulator.batch(pending)));
        pending.length = 0;
      }
      return results;
    }
    for (let next = pending[0]; next !== undefined; next = pending[0]) {
      results.push(await simulator.deliver(target, next));
      pending.shift();
    }
    return results;
  };

  const flush = (): Promise<DeliveryResult[]> => {
    const run = tail.then(deliverPending);
    tail = run.catch(() => undefined);
    return run;
  };

  const schedule = (intervalMs: number): void => {
    timer = setTimeout(() => {
      timer = undefined;
      flush().then(
        () => {
          if (active) schedule(intervalMs);
        },
        (error: unknown) => {
          failure ??= { error };
          active = false;
        },
      );
    }, intervalMs);
  };

  return {
    flush,
    start(intervalMs = DEFAULT_INTERVAL_MS) {
      if (!Number.isFinite(intervalMs) || intervalMs < 0) {
        throw new MynaError('intervalMs must be a number of milliseconds, 0 or more', {
          retryable: false,
        });
      }
      if (timer !== undefined) clearTimeout(timer);
      active = true;
      failure = undefined;
      schedule(intervalMs);
    },
    async stop() {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      await tail;
      const stopped = failure;
      failure = undefined;
      if (stopped !== undefined) throw stopped.error;
    },
  };
}

/** The status webhook for one step of a send's plan. */
function statusPayload(
  simulator: WebhookSimulator,
  message: AcceptedMessage,
  facts: SendFacts,
  step: StatusStep,
  timestamp: number,
): WebhookPayload {
  const common = {
    messageId: message.id,
    recipientId: facts.recipientId,
    recipientUserId: facts.recipientUserId,
    callbackData: facts.callbackData,
    timestamp,
  };
  if (typeof step === 'object' && step.status === 'failed') {
    return simulator.build('status.failed', {
      ...common,
      pricing: null,
      code: step.code,
      title: step.title,
      details: step.details,
    });
  }
  switch (step) {
    case 'sent':
    case 'delivered':
      return simulator.build(`status.${step}`, { ...common, pricing: facts.pricing });
    case 'read':
    case 'played':
    case 'deleted':
      return simulator.build(`status.${step}`, { ...common, pricing: null });
    default:
      throw new MynaError(`Unknown status step in the plan: ${JSON.stringify(step)}`, {
        retryable: false,
      });
  }
}

/**
 * What a send's statuses echo: the recipient, the callback data and the
 * pricing. A send to a phone number (`to`) names the recipient by that number
 * and its sample business-scoped user id; a send to a business-scoped user id
 * (`recipient`) by that id alone, as Meta does when it cannot share the
 * recipient's number. A template send is priced at its template's category
 * (lower case), or `utility` when the fake holds no template of that name; any
 * other send is a free service reply.
 */
function sendFacts(
  message: AcceptedMessage,
  templates: ReadonlyArray<FakeStoredTemplate>,
): SendFacts {
  const payload = isRecord(message.payload) ? message.payload : {};
  const to = typeof payload.to === 'string' ? payload.to.trim().replace(/^\+/, '') : undefined;
  const recipient =
    to === undefined && typeof payload.recipient === 'string'
      ? { recipientId: null, recipientUserId: payload.recipient.trim() }
      : { recipientId: to ?? '', recipientUserId: undefined };
  const callbackData =
    typeof payload.biz_opaque_callback_data === 'string'
      ? payload.biz_opaque_callback_data
      : undefined;
  if (payload.type !== 'template') return { ...recipient, callbackData, pricing: SERVICE_PRICING };

  const sent = isRecord(payload.template) ? payload.template : {};
  const language = isRecord(sent.language) ? sent.language.code : undefined;
  const match = templates.find(
    (template) =>
      template.name === sent.name && (language === undefined || template.language === language),
  );
  return {
    ...recipient,
    callbackData,
    pricing: {
      billable: true,
      pricing_model: 'PMP',
      type: 'regular',
      category: match?.category.toLowerCase() ?? 'utility',
    },
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
