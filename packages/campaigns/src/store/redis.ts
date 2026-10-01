import { createHash } from 'node:crypto';
import { classifyMetaError, MynaError } from '@mynakit/cloud-api';
import { Redis, type RedisOptions } from 'ioredis';
import { CampaignConflictError } from '../errors.js';
import {
  CALLBACK_DATA_TAG,
  isCampaignId,
  isRecipientKey,
  parseCallbackData,
  type RecipientRef,
  type RedisKeys,
  redisKeys,
} from '../ids.js';
import {
  applyRunTransition,
  nextFailureStreak,
  nextLimitPauses,
  type RunProgress,
  ZERO_COUNTERS,
} from '../status.js';
import type {
  Campaign,
  CampaignCounters,
  ListRecipientsOptions,
  ListRecipientsResult,
  RecipientRecord,
  RecipientState,
  RunState,
  RunStatus,
  StatusUpdate,
} from '../types.js';
import { RUN_STRING_FIELDS, STORE_SCRIPTS, type StoreScriptName } from './redis-scripts.js';
import {
  type CampaignStore,
  type ClaimResult,
  type EnqueueRecipientsResult,
  type FinishPassResult,
  type RecipientUpdate,
  type RunTransition,
  STORE_DEFAULTS,
  type StoreApplyStatusResult,
  type UpdateRecipientResult,
} from './store.js';

/** Options for {@link RedisCampaignStore}. */
export interface RedisCampaignStoreOptions {
  /**
   * An ioredis connection, the options to open one, or a Redis URL. One
   * connection can serve the store, the bucket and the queue. A connection the
   * store opens is closed by {@link RedisCampaignStore.close}; one passed in is
   * left to its owner. Its `keyPrefix` must be unset: use `prefix`.
   */
  readonly connection: Redis | RedisOptions | string;
  /** Prefix of every key. Default `myna:campaigns`. */
  readonly prefix?: string | undefined;
  /** How long a completed or cancelled campaign's keys live, in ms. Default 30 days. */
  readonly retentionMs?: number | undefined;
  /** How long a status for an unknown message id waits for its send, in ms. Default 10 minutes. */
  readonly parkedStatusTtlMs?: number | undefined;
  /**
   * The clock that stamps runs and records (`createdAt`, `claimedAt`,
   * `updatedAt`, …), in epoch ms. Default: Redis `TIME`, so every process
   * stamps from the same clock. Durations do not use it: retention and parked
   * statuses expire by Redis's own clock, whatever this one says.
   */
  readonly now?: (() => number) | undefined;
}

/** The keys a campaign script is given, besides the shared ones. */
interface CampaignKeys {
  /** The campaign id. */
  readonly id: string;
  /** `{prefix}:{campaignId}`: the base of the campaign's per-attempt keys. */
  readonly base: string;
  /** The run hash. */
  readonly run: string;
  /** The stored input, as JSON. */
  readonly input: string;
}

/** The run-hash field that counts writes to the run, for compare-and-set transitions. */
const VERSION_FIELD = 'v';

/** How often a run transition is tried again after losing a race to another write of the run. */
const MAX_RUN_WRITES = 50;

/** How often a script is sent while Redis answers that it does not hold it. */
const MAX_SCRIPT_SENDS = 5;

/** Every transition but `complete` ignores the progress; `complete` runs inside the store. */
const NO_PROGRESS: RunProgress = { passFinished: false, counters: ZERO_COUNTERS };

type ScriptCommand = (...args: ReadonlyArray<string | number>) => Promise<unknown>;
type Reply = Readonly<Record<string, unknown>>;

/**
 * A {@link CampaignStore} on Redis, shared by every process.
 *
 * - **Atomic steps.** Each recipient change, with its counter deltas, the run's
 *   `failureStreak` (raised only by a `failed` marked `countsTowardBreaker`,
 *   reset by `sent`) and `limitPauses` (reset by `sent`), the message-id index,
 *   the parked statuses it settles and the completion check, is one Lua script. So are a claim, an enqueue batch,
 *   the end of a pass and a purge. A run transition is computed by the same
 *   function as the memory store's, from a read of the run, and written by a
 *   script only if the run has not changed since; a lost race reads again.
 * - **Time.** Runs and records are stamped with Redis `TIME`, or with the
 *   `now` option when given. Retention and parked statuses are durations, and
 *   always run on Redis's clock: key expiry, and parked statuses checked
 *   against `TIME`.
 * - **Keys.** Every key is under `prefix`. A campaign's keys are
 *   `{prefix}:{campaignId}:…`: the stored input, the run, and per run attempt
 *   its counters, records and indexes, a fixed number whatever the audience
 *   size. The shared keys are the scheduled and active sets,
 *   `{prefix}:message:{messageId}` (the recipient a message id belongs to) and
 *   `{prefix}:parked:{messageId}`.
 * - **Retention.** When a campaign completes or is cancelled, every one of its
 *   keys expires after `retentionMs`, and a key written later expires with
 *   them. A message-id entry lives at most `retentionMs`; a parked status
 *   `parkedStatusTtlMs`.
 *
 * Redis must run with `maxmemory-policy noeviction`: an evicted record would
 * let a resume send again. A call on a closed connection fails at once with a
 * `MynaError`, and so does any call Redis fails. While the connection
 * reconnects, calls wait as ioredis queues them; on a connection with
 * `maxRetriesPerRequest: null`, as BullMQ workers need, they wait until Redis
 * is back.
 */
export class RedisCampaignStore implements CampaignStore {
  readonly #redis: Redis;
  readonly #ownsConnection: boolean;
  readonly #keys: RedisKeys;
  readonly #now: (() => number) | undefined;
  readonly #retentionMs: number;
  readonly #parkedTtlMs: number;
  readonly #messagePrefix: string;
  readonly #parkedPrefix: string;
  readonly #commands: Readonly<Record<StoreScriptName, string>>;

  /**
   * Build a store on a connection, and define its scripts on it. Nothing is
   * written until the first call.
   *
   * @throws {RangeError} when the prefix or a duration is not valid, or the
   *   connection has a `keyPrefix`.
   */
  constructor(options: RedisCampaignStoreOptions) {
    this.#keys = redisKeys(options.prefix);
    this.#retentionMs = duration(options.retentionMs, STORE_DEFAULTS.retentionMs, 'retentionMs');
    this.#parkedTtlMs = duration(
      options.parkedStatusTtlMs,
      STORE_DEFAULTS.parkedStatusTtlMs,
      'parkedStatusTtlMs',
    );
    this.#now = options.now;
    this.#messagePrefix = this.#keys.message('-').slice(0, -1);
    this.#parkedPrefix = this.#keys.parked('-').slice(0, -1);
    const { redis, owned } = open(options.connection);
    this.#redis = redis;
    this.#ownsConnection = owned;
    this.#commands = defineScripts(redis);
  }

  async createCampaign(input: Omit<Campaign, 'run' | 'counters'>): Promise<Campaign> {
    const campaign = this.#campaign(input.id);
    if (!campaign) throw new RangeError(`Invalid campaign id: ${input.id}`);
    const stored = JSON.stringify(input);
    const startAt = input.startAt === undefined ? undefined : String(input.startAt);
    const reply = await this.#script('create', campaign, [stored, optional(startAt)]);
    if (typeof reply.exists === 'string') {
      throw new CampaignConflictError(input.id, reply.exists as RunStatus, 'create');
    }
    return { ...JSON.parse(stored), run: runFrom(reply.run), counters: { ...ZERO_COUNTERS } };
  }

  async getCampaign(campaignId: string): Promise<Campaign | undefined> {
    const campaign = this.#campaign(campaignId);
    if (!campaign) return undefined;
    const reply = await this.#script('get', campaign, ['1']);
    if (!isHash(reply.run) || typeof reply.input !== 'string') return undefined;
    return { ...JSON.parse(reply.input), run: runFrom(reply.run), counters: countersFrom(reply) };
  }

  async transitionRun(campaignId: string, transition: RunTransition): Promise<RunState | null> {
    const campaign = this.#campaign(campaignId);
    if (!campaign) return null;
    if (transition.kind === 'complete') {
      const fence = transition.runAttempt === undefined ? undefined : String(transition.runAttempt);
      const reply = await this.#script('complete', campaign, [optional(fence)]);
      return isHash(reply.run) ? runFrom(reply.run) : null;
    }
    for (let tries = 0; tries < MAX_RUN_WRITES; tries += 1) {
      const read = await this.#script('readRun', campaign, []);
      if (!isHash(read.run)) return null;
      const before = runFrom(read.run);
      const next = applyRunTransition(before, transition, Number(read.now), NO_PROGRESS);
      if (!next) return null;
      const { set, removed } = runDiff(before, next);
      const written = await this.#script('writeRun', campaign, [
        read.run[VERSION_FIELD] ?? '',
        JSON.stringify(set),
        JSON.stringify(removed),
      ]);
      if (written.missing === true) return null;
      if (written.conflict === true) continue;
      return runFrom(written.run);
    }
    throw new MynaError(
      `Campaign ${campaignId}: the run kept changing, so ${transition.kind} was not applied`,
      { retryable: true },
    );
  }

  async dueScheduled(
    at: number,
    limit: number = STORE_DEFAULTS.dueLimit,
  ): Promise<ReadonlyArray<string>> {
    const count = rangeLimit(limit);
    if (count === 0 || Number.isNaN(at)) return [];
    return this.#exec(() =>
      this.#redis.zrangebyscore(this.#keys.scheduled, '-inf', score(at), 'LIMIT', 0, count),
    );
  }

  async activeCampaigns(): Promise<ReadonlyArray<string>> {
    return this.#exec(() => this.#redis.smembers(this.#keys.active));
  }

  async enqueueRecipients(
    campaignId: string,
    runAttempt: number,
    pass: number,
    keys: ReadonlyArray<string>,
  ): Promise<EnqueueRecipientsResult | null> {
    for (const key of keys) {
      if (!isRecipientKey(key)) throw new RangeError(`Invalid recipient key: ${key}`);
    }
    const campaign = this.#campaign(campaignId);
    if (!campaign || !isCount(runAttempt) || !isCount(pass)) return null;
    const reply = await this.#script('enqueue', campaign, [
      String(runAttempt),
      String(pass),
      ...new Set(keys),
    ]);
    if (reply.ok !== true) return null;
    return { keys: strings(reply.keys), created: Number(reply.created) };
  }

  async finishPass(
    campaignId: string,
    runAttempt: number,
    pass: number,
  ): Promise<FinishPassResult | null> {
    const campaign = this.#campaign(campaignId);
    if (!campaign || !isCount(runAttempt) || !isCount(pass)) return null;
    const reply = await this.#script('finishPass', campaign, [String(runAttempt), String(pass)]);
    if (reply.ok !== true) return null;
    const skipped = (Array.isArray(reply.skipped) ? reply.skipped : [])
      .map((entry: { previous: RecipientState; record: unknown }) => ({
        previous: entry.previous,
        record: recordFrom(entry.record),
      }))
      .sort((a, b) => byKey(a.record, b.record));
    return { skipped, ...completedFrom(reply) };
  }

  async claimRecipient(campaignId: string, runAttempt: number, key: string): Promise<ClaimResult> {
    const campaign = this.#campaign(campaignId);
    if (!campaign || !isCount(runAttempt)) return { outcome: 'missing' };
    const reply = await this.#script('claim', campaign, [String(runAttempt), key]);
    const { outcome } = reply;
    if (outcome === 'claimed' || outcome === 'in-flight' || outcome === 'done') {
      return { outcome, record: recordFrom(reply.record) };
    }
    return { outcome: 'missing' };
  }

  async updateRecipient(update: RecipientUpdate): Promise<UpdateRecipientResult | null> {
    if (!isRecipientKey(update.key)) throw new RangeError(`Invalid recipient key: ${update.key}`);
    const campaign = this.#campaign(update.campaignId);
    if (!campaign || !isCount(update.runAttempt)) return null;
    const reply = await this.#script('update', campaign, [
      String(update.runAttempt),
      update.key,
      update.state,
      update.from === undefined ? '' : JSON.stringify(update.from.map((state) => state ?? '')),
      update.claimedAt === undefined ? '' : String(update.claimedAt),
      optional(update.reason),
      optional(update.error === undefined ? undefined : JSON.stringify(update.error)),
      optional(update.messageId),
      optional(update.messageStatus),
      optional(update.pass === undefined ? undefined : String(update.pass)),
      streakStep(update),
      nextLimitPauses(1, update) === 0 ? 'reset' : 'keep',
    ]);
    if (reply.ok !== true) return null;
    return {
      record: recordFrom(reply.record),
      previous: reply.previous === '' ? null : (reply.previous as RecipientState),
      failureStreak: Number(reply.failureStreak),
      ...completedFrom(reply),
    };
  }

  async applyStatus(update: StatusUpdate): Promise<StoreApplyStatusResult> {
    const ref = parseCallbackData(update.callbackData);
    if (update.callbackData !== undefined && !ref) return { outcome: 'ignored' };
    const status = JSON.stringify(statusPayload(update));
    let target: RecipientRef | undefined = ref;
    if (!target) {
      const keys = [this.#keys.message(update.messageId), this.#keys.parked(update.messageId)];
      const indexed = await this.#call('park', keys, [status, String(this.#parkedTtlMs)]);
      if (indexed === '') return { outcome: 'parked' };
      target = parseCallbackData(`${CALLBACK_DATA_TAG}|${String(indexed)}`);
    }
    const campaign = target && this.#campaign(target.campaignId);
    if (!target || !campaign) return { outcome: 'ignored' };
    const reply = await this.#script('applyStatus', campaign, [
      String(target.runAttempt),
      target.recipientKey,
      status,
    ]);
    if (reply.outcome !== 'applied' && reply.outcome !== 'unchanged') return { outcome: 'ignored' };
    const record = recordFrom(reply.record);
    return {
      outcome: reply.outcome,
      campaignId: target.campaignId,
      recipientKey: target.recipientKey,
      state: record.state,
      previous: reply.previous as RecipientState,
      record,
      ...completedFrom(reply),
    };
  }

  async getCounters(campaignId: string): Promise<CampaignCounters | undefined> {
    const campaign = this.#campaign(campaignId);
    if (!campaign) return undefined;
    const reply = await this.#script('get', campaign, ['0']);
    return isHash(reply.run) ? countersFrom(reply) : undefined;
  }

  async listRecipients(
    campaignId: string,
    options: ListRecipientsOptions = {},
  ): Promise<ListRecipientsResult> {
    const campaign = this.#campaign(campaignId);
    const limit = Math.min(
      STORE_DEFAULTS.maxPageSize,
      Math.max(1, Math.floor(options.limit ?? STORE_DEFAULTS.pageSize)),
    );
    const states = options.states === undefined ? undefined : [...new Set(options.states)];
    if (!campaign || Number.isNaN(limit) || states?.length === 0) return { recipients: [] };
    const reply = await this.#script('list', campaign, [
      String(limit),
      optional(options.cursor),
      ...(states ?? []),
    ]);
    const matching = recordsFrom(reply).sort(byKey);
    const page = matching.slice(0, limit);
    const last = page.at(-1);
    return {
      recipients: page,
      ...(matching.length > limit && last ? { cursor: last.key } : {}),
    };
  }

  async staleClaims(
    campaignId: string,
    claimedBefore: number,
    limit: number = STORE_DEFAULTS.staleLimit,
  ): Promise<ReadonlyArray<RecipientRecord>> {
    const campaign = this.#campaign(campaignId);
    const count = rangeLimit(limit);
    if (!campaign || count === 0 || Number.isNaN(claimedBefore)) return [];
    const reply = await this.#script('stale', campaign, [score(claimedBefore), String(count)]);
    return recordsFrom(reply).filter(
      (r) => r.state === 'sending' && r.claimedAt !== undefined && r.claimedAt < claimedBefore,
    );
  }

  async purge(campaignId: string): Promise<boolean> {
    const campaign = this.#campaign(campaignId);
    if (!campaign) return false;
    const found = await this.#scan(this.#keys.campaignPattern(campaignId));
    const reply = await this.#script('purge', campaign, [], found);
    if (typeof reply.conflict === 'string') {
      throw new CampaignConflictError(campaignId, reply.conflict as RunStatus, 'purge');
    }
    return reply.purged === true;
  }

  /**
   * Close the connection, if the store opened it from options or a URL. A
   * connection passed in is left open for its owner. Calls made after this
   * fail with a `MynaError`.
   */
  async close(): Promise<void> {
    if (!this.#ownsConnection || this.#redis.status === 'end') return;
    try {
      await this.#redis.quit();
    } catch {
      this.#redis.disconnect();
    }
  }

  /** The keys of a campaign, or `undefined` for an id no campaign can have. */
  #campaign(campaignId: string): CampaignKeys | undefined {
    if (!isCampaignId(campaignId)) return undefined;
    return {
      id: campaignId,
      base: this.#keys.campaign(campaignId),
      run: this.#keys.campaign(campaignId, 'run'),
      input: this.#keys.campaign(campaignId, 'campaign'),
    };
  }

  /** Run a campaign script with the shared keys and arguments, and parse its JSON answer. */
  async #script(
    name: Exclude<StoreScriptName, 'park'>,
    campaign: CampaignKeys,
    args: ReadonlyArray<string>,
    extraKeys: ReadonlyArray<string> = [],
  ): Promise<Reply> {
    const keys = [campaign.run, campaign.input, this.#keys.scheduled, this.#keys.active];
    const header = [
      campaign.id,
      campaign.base,
      String(this.#retentionMs),
      String(this.#parkedTtlMs),
      this.#messagePrefix,
      this.#parkedPrefix,
      this.#now === undefined ? '' : String(Math.floor(this.#now())),
    ];
    const reply = await this.#call(name, [...keys, ...extraKeys], [...header, ...args]);
    return JSON.parse(String(reply)) as Reply;
  }

  async #call(
    name: StoreScriptName,
    keys: ReadonlyArray<string>,
    args: ReadonlyArray<string>,
  ): Promise<unknown> {
    const command = (this.#redis as unknown as Record<string, ScriptCommand>)[
      this.#commands[name]
    ] as ScriptCommand;
    return this.#exec(async () => {
      // ioredis loads a script Redis has forgotten and sends it once more. A
      // script that is still missing never ran, so sending it again is safe.
      for (let tries = 1; ; tries += 1) {
        try {
          return await command.call(this.#redis, keys.length, ...keys, ...args);
        } catch (error) {
          if (tries >= MAX_SCRIPT_SENDS || !isNoScript(error)) throw error;
        }
      }
    });
  }

  /** Run a Redis call, failing at once on a closed connection and turning errors into `MynaError`s. */
  async #exec<T>(call: () => Promise<T>): Promise<T> {
    if (this.#redis.status === 'end') {
      throw new MynaError('Campaign store: the Redis connection is closed', { retryable: false });
    }
    try {
      return await call();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new MynaError(`Campaign store: Redis failed: ${message}`, {
        retryable: true,
        cause: error,
      });
    }
  }

  async #scan(pattern: string): Promise<string[]> {
    const found = new Set<string>();
    let cursor = '0';
    do {
      const [next, keys] = await this.#exec(() =>
        this.#redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000),
      );
      for (const key of keys) found.add(key);
      cursor = next;
    } while (cursor !== '0');
    return [...found];
  }
}

/** Open the connection the options name, or take the one given. */
function open(connection: Redis | RedisOptions | string): { redis: Redis; owned: boolean } {
  if (typeof connection !== 'string' && isRedis(connection)) {
    if (connection.options.keyPrefix) throw keyPrefixError();
    return { redis: connection, owned: false };
  }
  if (typeof connection !== 'string' && connection.keyPrefix) throw keyPrefixError();
  const redis = typeof connection === 'string' ? new Redis(connection) : new Redis(connection);
  // Failures reach the caller through the calls that hit them.
  redis.on('error', () => {});
  return { redis, owned: true };
}

function isRedis(value: Redis | RedisOptions): value is Redis {
  return (
    typeof (value as Redis).defineCommand === 'function' &&
    typeof (value as Redis).sendCommand === 'function'
  );
}

/** Redis's answer to a script it does not hold: the script did not run. */
function isNoScript(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('NOSCRIPT');
}

function keyPrefixError(): RangeError {
  return new RangeError('The connection has a keyPrefix; give the store a prefix instead');
}

/**
 * Define the store's scripts on the connection. Each command name carries a
 * hash of its source, so stores of different versions can share a connection.
 */
function defineScripts(redis: Redis): Record<StoreScriptName, string> {
  const commands = {} as Record<StoreScriptName, string>;
  for (const [name, lua] of Object.entries(STORE_SCRIPTS) as Array<[StoreScriptName, string]>) {
    const hash = createHash('sha1').update(lua).digest('hex').slice(0, 12);
    const command = `mynaCampaignStore_${name}_${hash}`;
    if (!(command in redis)) redis.defineCommand(command, { lua });
    commands[name] = command;
  }
  return commands;
}

function duration(value: number | undefined, fallback: number, name: string): number {
  const ms = value ?? fallback;
  if (!Number.isFinite(ms) || ms <= 0) throw new RangeError(`Invalid ${name}: ${ms}`);
  return Math.ceil(ms);
}

/** A script argument for an optional string: `''` when absent, `'=' + value` when present. */
function optional(value: string | undefined): string {
  return value === undefined ? '' : `=${value}`;
}

/** A sorted-set score bound. */
function score(value: number): string {
  if (value === Number.POSITIVE_INFINITY) return '+inf';
  if (value === Number.NEGATIVE_INFINITY) return '-inf';
  return String(value);
}

/** A `LIMIT` count for a range: the floor of a non-negative limit, `-1` for no limit. */
function rangeLimit(limit: number): number {
  if (limit === Number.POSITIVE_INFINITY) return -1;
  if (!(limit > 0)) return 0;
  return Math.floor(limit);
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function isHash(value: unknown): value is Readonly<Record<string, string>> {
  return (
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'status') === 'string'
  );
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function byKey(a: RecipientRecord, b: RecipientRecord): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** A run state from the run hash: strings, `haltReason` as JSON, every other field a number. */
function runFrom(value: unknown): RunState {
  const run: Record<string, unknown> = {};
  for (const [field, raw] of Object.entries(value as Record<string, string>)) {
    if (field === VERSION_FIELD) continue;
    if (RUN_STRING_FIELDS.has(field)) run[field] = raw;
    else if (field === 'haltReason') run[field] = JSON.parse(raw);
    else run[field] = Number(raw);
  }
  return run as unknown as RunState;
}

/** The run hash fields of a run state. */
function runFields(run: RunState): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [field, value] of Object.entries(run)) {
    if (value === undefined) continue;
    fields[field] = typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  return fields;
}

/** The fields a transition sets and removes. */
function runDiff(
  before: RunState,
  after: RunState,
): { set: Record<string, string>; removed: string[] } {
  const from = runFields(before);
  const to = runFields(after);
  const set: Record<string, string> = {};
  for (const [field, value] of Object.entries(to)) {
    if (from[field] !== value) set[field] = value;
  }
  return { set, removed: Object.keys(from).filter((field) => !(field in to)) };
}

function countersFrom(reply: Reply): CampaignCounters {
  const stored = (reply.counters ?? {}) as Record<string, unknown>;
  const counters: Record<string, number> = {};
  for (const name of Object.keys(ZERO_COUNTERS)) counters[name] = Number(stored[name] ?? 0);
  return counters as unknown as CampaignCounters;
}

function recordFrom(value: unknown): RecipientRecord {
  return value as RecipientRecord;
}

function recordsFrom(reply: Reply): RecipientRecord[] {
  return strings(reply.records).map((raw) => JSON.parse(raw) as RecipientRecord);
}

function completedFrom(reply: Reply): { completed?: RunState } {
  return isHash(reply.completed) ? { completed: runFrom(reply.completed) } : {};
}

/** The step a send-side change makes to the run's `failureStreak`, by the shared rule. */
function streakStep(update: RecipientUpdate): 'add' | 'reset' | 'keep' {
  const probe = nextFailureStreak(1, update);
  return probe > 1 ? 'add' : probe === 0 ? 'reset' : 'keep';
}

/**
 * What a status script needs of a status: its status and message id, its time
 * in ms when it has a valid one, the error a `failed` status records (with
 * cloud-api's category) and its pricing.
 */
function statusPayload(update: StatusUpdate): Record<string, unknown> {
  const payload: Record<string, unknown> = { status: update.status, messageId: update.messageId };
  const seconds = Number(update.timestamp);
  if (Number.isFinite(seconds) && seconds > 0) payload.at = Math.round(seconds * 1000);
  const error = update.status === 'failed' ? update.errors?.[0] : undefined;
  if (error) {
    const message = error.message ?? error.title;
    payload.error = {
      code: error.code,
      category: classifyMetaError({ code: error.code }).category,
      ...(message === undefined ? {} : { message }),
    };
  }
  if (update.pricing !== undefined) payload.pricing = update.pricing;
  return payload;
}
