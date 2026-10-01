import { MynaError, type WebhookPayload } from '@mynakit/cloud-api';
import type { FakeGraphApi } from '@mynakit/cloud-api/testing';
import { SIMULATOR_DEFAULTS } from '../defaults.js';
import { isWebhookEventName } from '../events/names.js';
import type { WebhookEventName } from '../events/types.js';
import type { WebhookRequest } from '../router/types.js';
import { computeSignature } from '../signature.js';
import { opaque } from './builders/context.js';
import { BUILDERS, type BuildContext, type Builder } from './builders/index.js';
import { deliverRequest } from './deliver.js';
import { createStatusLoop } from './loop.js';
import { parseRecordedWebhook } from './recorded.js';
import { loadRecordedWebhooks, replayRecordings } from './replay.js';
import type {
  BuildInput,
  DeliveryOptions,
  DeliveryResult,
  DeliveryTarget,
  RecordedWebhook,
  ReplayOptions,
  SimulatorOptions,
  StatusLoop,
  StatusLoopOptions,
} from './types.js';

/** First inbound media id, one below the first the simulator hands out. */
const MEDIA_ID_BASE = 500_000_000_000_000;

/** The order of the item arrays in a `messages` change, as events are produced from them. */
const ITEM_ARRAYS = ['messages', 'statuses', 'errors'] as const;

/** The keys a `messages` change value may have for `batch()` to merge it with its neighbour. */
const MERGEABLE_VALUE_KEYS: ReadonlySet<string> = new Set([
  'messaging_product',
  'metadata',
  'contacts',
  ...ITEM_ARRAYS,
]);

/** The keys an entry, and a change, may have for `batch()` to join it with its neighbour. */
const ENTRY_KEYS: ReadonlySet<string> = new Set(['id', 'time', 'changes']);
const CHANGE_KEYS: ReadonlySet<string> = new Set(['field', 'value']);

type Entry = WebhookPayload['entry'][number];
type JsonObject = Record<string, unknown>;

/**
 * Builds signed, realistic webhook payloads for every event, delivers them to a
 * router or a local URL, turns sends to the fake Graph API into status webhooks,
 * and replays recorded webhooks. It is deterministic: ids come from a counter
 * and time from `now()`.
 *
 * ```ts
 * const sim = new WebhookSimulator({ appSecret: 'test-secret' });
 * const payload = sim.build('message.text', { body: 'Hi' });
 * const { status } = await sim.deliver(router, payload);
 * ```
 */
export class WebhookSimulator {
  readonly #appSecret: string;
  readonly #escapeNonAscii: boolean;
  readonly #allowRemote: boolean;
  readonly #context: BuildContext;

  /**
   * Create a simulator that signs with `options.appSecret`. Every other option
   * has a default in `SIMULATOR_DEFAULTS`.
   *
   * @throws {MynaError} when `appSecret` is missing or empty.
   */
  constructor(options: SimulatorOptions) {
    if (typeof options?.appSecret !== 'string' || options.appSecret === '') {
      throw new MynaError('appSecret is required', { retryable: false });
    }
    this.#appSecret = options.appSecret;
    this.#escapeNonAscii = options.escapeNonAscii ?? SIMULATOR_DEFAULTS.escapeNonAscii;
    this.#allowRemote = options.allowRemote ?? SIMULATOR_DEFAULTS.allowRemote;

    const now = options.now ?? SIMULATOR_DEFAULTS.now;
    // Ids are a hash of the clock at construction and a counter: the same for
    // the same clock, different from one run to the next on the real clock.
    const seed = now().getTime();
    let messages = 0;
    let media = 0;
    this.#context = {
      businessAccountId: options.businessAccountId ?? SIMULATOR_DEFAULTS.businessAccountId,
      phoneNumberId: options.phoneNumberId ?? SIMULATOR_DEFAULTS.phoneNumberId,
      displayPhoneNumber: options.displayPhoneNumber ?? SIMULATOR_DEFAULTS.displayPhoneNumber,
      user: options.user ?? SIMULATOR_DEFAULTS.user,
      profileName: options.profileName ?? SIMULATOR_DEFAULTS.profileName,
      now,
      nextMessageId: () => {
        messages += 1;
        return `wamid.${opaque(`${seed}:${messages}`, 43)}`;
      },
      nextMediaId: () => {
        media += 1;
        return String(MEDIA_ID_BASE + media);
      },
    };
  }

  /**
   * A payload holding one event of `name`, with realistic defaults that `input`
   * overrides. Message and status items follow Meta's wire conventions: digits
   * without `+`, timestamps as strings of Unix seconds, `wamid.` ids.
   *
   * @throws {MynaError} for a name that is not one of `WEBHOOK_EVENT_NAMES`.
   */
  build<N extends WebhookEventName>(name: N, input?: BuildInput[N]): WebhookPayload {
    if (!isWebhookEventName(name)) {
      throw new MynaError(`Unknown webhook event name: ${String(name)}`, { retryable: false });
    }
    const builder = BUILDERS[name] as Builder<N>;
    return structuredClone(builder(this.#context, input ?? ({} as BuildInput[N])));
  }

  /**
   * One payload holding the entries of all `payloads`, in order, so its events
   * dispatch in the order of the payloads given. As Graph does, neighbouring
   * entries of one account (with the same `time`) become one entry, and
   * neighbouring `messages` changes of one phone number become one change when
   * that keeps every item in order (messages before statuses before errors) and
   * they list the same contacts. The inputs are not changed.
   */
  batch(payloads: ReadonlyArray<WebhookPayload>): WebhookPayload {
    const entries: Entry[] = [];
    for (const payload of payloads) {
      for (const entry of structuredClone(payload.entry)) {
        const last = entries.at(-1);
        if (last !== undefined && mergeableEntries(last, entry)) {
          for (const change of entry.changes) appendChange(last.changes, change);
        } else {
          const changes = entry.changes;
          const copy: Entry = { ...entry, changes: [] };
          for (const change of changes) appendChange(copy.changes, change);
          entries.push(copy);
        }
      }
    }
    return { object: payloads[0]?.object ?? 'whatsapp_business_account', entry: entries };
  }

  /** The `X-Hub-Signature-256` value for `body` under the simulator's app secret. */
  sign(body: Uint8Array | string): string {
    return computeSignature(body, this.#appSecret);
  }

  /**
   * A signed POST of `payload`, ready for `WebhookRouter.handle()`. The body is
   * the payload as JSON, with non-ASCII characters escaped unless
   * `escapeNonAscii` is off; `rawBody` holds exactly the bytes that were signed.
   * Headers: `content-type`, `x-hub-signature-256` (unless `signature: null`),
   * `x-myna-simulator: 1`, then `options.headers`.
   */
  request(payload: WebhookPayload, options: DeliveryOptions = {}): WebhookRequest {
    return this.#request(payload, options, this.#escapeNonAscii);
  }

  /**
   * Sign `payload` and deliver it to a router in this process, or POST it to a
   * URL. A URL must be on a loopback host unless the simulator was created with
   * `allowRemote`; another host throws before anything is sent.
   */
  deliver(
    target: DeliveryTarget,
    payload: WebhookPayload,
    options: DeliveryOptions = {},
  ): Promise<DeliveryResult> {
    return this.#deliver(target, payload, options, this.#escapeNonAscii);
  }

  /**
   * Watch the sends a fake Graph API accepts and deliver each one's statuses to
   * `target`: `sent`, `delivered` and `read` by default. Each status echoes the
   * send's recipient and callback data; `sent` and `delivered` carry pricing.
   */
  loop(
    graph: Pick<FakeGraphApi, 'accepted' | 'templates'>,
    target: DeliveryTarget,
    options: StatusLoopOptions = {},
  ): StatusLoop {
    return createStatusLoop(this, graph, target, options, this.#context.now);
  }

  /**
   * Re-sign and deliver recorded webhooks, from a file, a directory (in file
   * name order) or an array, back to back or with their recorded gaps. Every
   * recording is read and checked before the first delivery. A recording made
   * with `nonAsciiEscaped` set is re-encoded the same way.
   */
  async replay(
    target: DeliveryTarget,
    source: string | ReadonlyArray<RecordedWebhook>,
    options: ReplayOptions = {},
  ): Promise<DeliveryResult[]> {
    const recordings =
      typeof source === 'string'
        ? await loadRecordedWebhooks(source)
        : source.map((recording, index) => parseRecordedWebhook(recording, `Recording ${index}`));
    return replayRecordings(recordings, options, (recording) =>
      this.#deliver(
        target,
        recording.body,
        {},
        recording.meta.nonAsciiEscaped ?? this.#escapeNonAscii,
      ),
    );
  }

  #request(
    payload: WebhookPayload,
    options: DeliveryOptions,
    escapeNonAscii: boolean,
  ): WebhookRequest {
    const rawBody = new TextEncoder().encode(serialise(payload, escapeNonAscii));
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (options.signature !== null) {
      headers['x-hub-signature-256'] =
        options.signature ?? computeSignature(rawBody, options.appSecret ?? this.#appSecret);
    }
    headers['x-myna-simulator'] = '1';
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    return { method: 'POST', headers, rawBody };
  }

  async #deliver(
    target: DeliveryTarget,
    payload: WebhookPayload,
    options: DeliveryOptions,
    escapeNonAscii: boolean,
  ): Promise<DeliveryResult> {
    const request = this.#request(payload, options, escapeNonAscii);
    const { status, body } = await deliverRequest(target, request, {
      allowRemote: this.#allowRemote,
    });
    return { status, body, payload };
  }
}

/**
 * `payload` as JSON. With `escapeNonAscii`, every character above U+007F is written as
 * a lowercase `\uXXXX` escape (characters outside the BMP as their surrogate
 * pair), which is how Graph has encoded webhook bodies.
 */
function serialise(payload: WebhookPayload, escapeNonAscii: boolean): string {
  const json = JSON.stringify(payload);
  return escapeNonAscii
    ? json.replace(
        /[\u0080-￿]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
      )
    : json;
}

/** Two entries `batch()` may join: the same account and time, and nothing else on either. */
function mergeableEntries(a: Entry, b: Entry): boolean {
  return a.id === b.id && a.time === b.time && onlyKeys(a, ENTRY_KEYS) && onlyKeys(b, ENTRY_KEYS);
}

/** Add `change` to `changes`, joined with the last one when `batch()` may. */
function appendChange(changes: Entry['changes'], change: Entry['changes'][number]): void {
  const last = changes.at(-1) as JsonObject | undefined;
  const next = change as JsonObject;
  const merged = last === undefined ? undefined : mergeChanges(last, next);
  if (merged === undefined) changes.push(change);
  else changes[changes.length - 1] = merged as Entry['changes'][number];
}

/** One `messages` change holding the items of `a` then `b`, or `undefined` when they must stay apart. */
function mergeChanges(a: JsonObject, b: JsonObject): JsonObject | undefined {
  if (a.field !== 'messages' || b.field !== 'messages') return undefined;
  if (!onlyKeys(a, CHANGE_KEYS) || !onlyKeys(b, CHANGE_KEYS)) return undefined;
  const x = a.value;
  const y = b.value;
  if (!isJsonObject(x) || !isJsonObject(y)) return undefined;
  if (!onlyKeys(x, MERGEABLE_VALUE_KEYS) || !onlyKeys(y, MERGEABLE_VALUE_KEYS)) return undefined;
  if (x.messaging_product !== y.messaging_product) return undefined;
  if (!sameJson(x.metadata, y.metadata) || !sameJson(x.contacts, y.contacts)) return undefined;
  const kinds = (value: JsonObject) =>
    ITEM_ARRAYS.flatMap((kind, rank) => (Array.isArray(value[kind]) ? [rank] : []));
  const lastOfA = Math.max(...kinds(x));
  const firstOfB = Math.min(...kinds(y));
  if (!Number.isFinite(lastOfA) || !Number.isFinite(firstOfB) || firstOfB < lastOfA) {
    return undefined;
  }
  const value: JsonObject = { ...x };
  for (const kind of ITEM_ARRAYS) {
    const items = [...asArray(x[kind]), ...asArray(y[kind])];
    if (items.length > 0) value[kind] = items;
  }
  return { ...a, value };
}

function asArray(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

function onlyKeys(value: object, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
