import { classifyMetaError, DELIVERY_STATUS_RANK, type DeliveryStatus } from '@mynakit/cloud-api';
import { CampaignConflictError } from '../errors.js';
import { isCampaignId, isRecipientKey, parseCallbackData, type RecipientRef } from '../ids.js';
import {
  addCounters,
  applyRunTransition,
  canUpdateRecipient,
  counterDeltas,
  nextFailureStreak,
  nextLimitPauses,
  reduceStatus,
  SENDABLE_STATES,
  ZERO_COUNTERS,
} from '../status.js';
import type {
  Campaign,
  CampaignCounters,
  ListRecipientsOptions,
  ListRecipientsResult,
  MemoryCampaignStoreOptions,
  RecipientRecord,
  RecipientState,
  RunState,
  StatusUpdate,
} from '../types.js';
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

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface AttemptEntry {
  readonly records: Map<string, RecipientRecord>;
  counters: CampaignCounters;
  /** The last pass {@link CampaignStore.finishPass} ran for; 0 for none. */
  finishedPass: number;
}

interface CampaignEntry {
  readonly input: Omit<Campaign, 'run' | 'counters'>;
  run: RunState;
  readonly attempts: Map<number, AttemptEntry>;
  expiresAt: number | undefined;
}

interface ParkedStatus {
  readonly update: StatusUpdate;
  readonly expiresAt: number;
}

/**
 * A {@link CampaignStore} in process memory, for tests and single-process use.
 * Every method runs to completion without yielding, so each one is atomic.
 * Data is lost when the process ends.
 */
export class MemoryCampaignStore implements CampaignStore {
  readonly #now: () => number;
  readonly #retentionMs: number;
  readonly #parkedTtlMs: number;
  readonly #campaigns = new Map<string, CampaignEntry>();
  readonly #messages = new Map<string, RecipientRef>();
  readonly #parked = new Map<string, ParkedStatus[]>();

  constructor(options: MemoryCampaignStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#retentionMs = options.retentionMs ?? STORE_DEFAULTS.retentionMs;
    this.#parkedTtlMs = options.parkedStatusTtlMs ?? STORE_DEFAULTS.parkedStatusTtlMs;
  }

  async createCampaign(input: Omit<Campaign, 'run' | 'counters'>): Promise<Campaign> {
    if (!isCampaignId(input.id)) throw new RangeError(`Invalid campaign id: ${input.id}`);
    const existing = this.#entry(input.id);
    if (existing) throw new CampaignConflictError(input.id, existing.run.status, 'create');
    const now = this.#now();
    const entry: CampaignEntry = {
      input: structuredClone(input),
      run: {
        status: 'scheduled',
        runAttempt: 0,
        pass: 0,
        limitPauses: 0,
        failureStreak: 0,
        createdAt: now,
        ...(input.startAt === undefined ? {} : { startAt: input.startAt }),
        updatedAt: now,
      },
      attempts: new Map(),
      expiresAt: undefined,
    };
    this.#campaigns.set(input.id, entry);
    return this.#view(entry);
  }

  async getCampaign(campaignId: string): Promise<Campaign | undefined> {
    const entry = this.#entry(campaignId);
    return entry ? this.#view(entry) : undefined;
  }

  async transitionRun(campaignId: string, transition: RunTransition): Promise<RunState | null> {
    const entry = this.#entry(campaignId);
    if (!entry) return null;
    const attempt = entry.attempts.get(entry.run.runAttempt);
    const now = this.#now();
    const next = applyRunTransition(entry.run, transition, now, {
      passFinished: attempt !== undefined && attempt.finishedPass === entry.run.pass,
      counters: attempt?.counters ?? ZERO_COUNTERS,
    });
    if (!next) return null;
    if (next.runAttempt !== entry.run.runAttempt) {
      entry.attempts.set(next.runAttempt, {
        records: new Map(),
        counters: ZERO_COUNTERS,
        finishedPass: 0,
      });
    }
    this.#setRun(entry, next, now);
    return structuredClone(next);
  }

  async dueScheduled(
    at: number,
    limit: number = STORE_DEFAULTS.dueLimit,
  ): Promise<ReadonlyArray<string>> {
    const due: Array<[string, number]> = [];
    for (const id of [...this.#campaigns.keys()]) {
      const entry = this.#entry(id);
      if (entry?.run.status !== 'scheduled') continue;
      const startAt = entry.run.startAt ?? entry.run.createdAt;
      if (startAt <= at) due.push([id, startAt]);
    }
    due.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
    return due.slice(0, Math.max(0, limit)).map(([id]) => id);
  }

  async activeCampaigns(): Promise<ReadonlyArray<string>> {
    const ids: string[] = [];
    for (const id of [...this.#campaigns.keys()]) {
      const status = this.#entry(id)?.run.status;
      if (status === 'running' || status === 'paused' || status === 'halted') ids.push(id);
    }
    return ids;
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
    const entry = this.#entry(campaignId);
    const { run } = entry ?? {};
    if (!entry || !run || run.runAttempt !== runAttempt || run.pass !== pass) return null;
    if (run.status !== 'running' && run.status !== 'paused') return null;
    const attempt = this.#attempt(entry, runAttempt);
    const now = this.#now();
    const enqueue: string[] = [];
    let created = 0;
    for (const key of new Set(keys)) {
      const record = attempt.records.get(key);
      if (!record) {
        this.#write(attempt, null, {
          campaignId,
          runAttempt,
          key,
          state: 'queued',
          pass,
          updatedAt: now,
        });
        created += 1;
        enqueue.push(key);
      } else if (SENDABLE_STATES.has(record.state)) {
        attempt.records.set(key, { ...record, pass, updatedAt: now });
        enqueue.push(key);
      }
    }
    return { keys: enqueue, created };
  }

  async finishPass(
    campaignId: string,
    runAttempt: number,
    pass: number,
  ): Promise<FinishPassResult | null> {
    const entry = this.#entry(campaignId);
    const run = entry?.run;
    if (!entry || !run || run.runAttempt !== runAttempt || run.pass !== pass) return null;
    if (run.status !== 'running' && run.status !== 'paused' && run.status !== 'halted') return null;
    const attempt = this.#attempt(entry, runAttempt);
    const now = this.#now();
    const skipped: Array<FinishPassResult['skipped'][number]> = [];
    const pending = [...attempt.records.values()]
      .filter((record) => SENDABLE_STATES.has(record.state) && record.pass < pass)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const record of pending) {
      const next: RecipientRecord = {
        ...record,
        state: 'skipped',
        reason: 'not_in_audience',
        updatedAt: now,
      };
      this.#write(attempt, record, next);
      skipped.push({ previous: record.state, record: structuredClone(next) });
    }
    attempt.finishedPass = pass;
    const completed = this.#completeIfDone(entry, runAttempt);
    return { skipped, ...(completed ? { completed } : {}) };
  }

  async claimRecipient(campaignId: string, runAttempt: number, key: string): Promise<ClaimResult> {
    const record = this.#entry(campaignId)?.attempts.get(runAttempt)?.records.get(key);
    if (!record) return { outcome: 'missing' };
    if (record.state === 'sending')
      return { outcome: 'in-flight', record: structuredClone(record) };
    if (!SENDABLE_STATES.has(record.state))
      return { outcome: 'done', record: structuredClone(record) };
    const now = this.#now();
    const claimed: RecipientRecord = {
      ...record,
      state: 'sending',
      claimedAt: now,
      updatedAt: now,
    };
    this.#campaigns.get(campaignId)?.attempts.get(runAttempt)?.records.set(key, claimed);
    return { outcome: 'claimed', record: structuredClone(claimed) };
  }

  async updateRecipient(update: RecipientUpdate): Promise<UpdateRecipientResult | null> {
    if (!isRecipientKey(update.key)) throw new RangeError(`Invalid recipient key: ${update.key}`);
    const entry = this.#entry(update.campaignId);
    const attempt = entry?.attempts.get(update.runAttempt);
    if (!entry || !attempt) return null;
    const record = attempt.records.get(update.key) ?? null;
    const previous = record?.state ?? null;
    if (update.from && !update.from.includes(previous)) return null;
    if (update.claimedAt !== undefined && record?.claimedAt !== update.claimedAt) return null;
    if (!canUpdateRecipient(previous, update.state)) return null;
    const now = this.#now();

    let next: Mutable<RecipientRecord>;
    if (record === null) {
      next = {
        campaignId: update.campaignId,
        runAttempt: update.runAttempt,
        key: update.key,
        state: update.state,
        pass: update.pass ?? entry.run.pass,
        updatedAt: now,
      };
    } else {
      next = { ...record, updatedAt: now };
      next.state = update.state === 'sent' ? reduceStatus(record.state, 'sent') : update.state;
    }
    if (update.state === 'sent') {
      if (next.messageId === undefined && update.messageId !== undefined)
        next.messageId = update.messageId;
      if (update.messageStatus !== undefined) next.messageStatus = update.messageStatus;
    }
    if (next.state !== previous) {
      delete next.reason;
      if (update.reason !== undefined) next.reason = update.reason;
    }
    if (update.error !== undefined) next.error = structuredClone(update.error);

    this.#write(attempt, record, next);
    if (next.messageId !== undefined) {
      this.#indexMessage(next.messageId, {
        campaignId: update.campaignId,
        runAttempt: update.runAttempt,
        recipientKey: update.key,
      });
    }
    if (update.runAttempt === entry.run.runAttempt) {
      const failureStreak = nextFailureStreak(entry.run.failureStreak, update);
      const limitPauses = nextLimitPauses(entry.run.limitPauses, update);
      if (failureStreak !== entry.run.failureStreak || limitPauses !== entry.run.limitPauses) {
        entry.run = { ...entry.run, failureStreak, limitPauses, updatedAt: now };
      }
    }
    const current = attempt.records.get(update.key) ?? next;
    const completed = this.#completeIfDone(entry, update.runAttempt);
    return {
      record: structuredClone(current),
      previous,
      failureStreak: entry.run.failureStreak,
      ...(completed ? { completed } : {}),
    };
  }

  async applyStatus(update: StatusUpdate): Promise<StoreApplyStatusResult> {
    const ref = parseCallbackData(update.callbackData);
    if (update.callbackData !== undefined && !ref) return { outcome: 'ignored' };
    const target = ref ?? this.#messages.get(update.messageId);
    if (!target) {
      this.#park(update);
      return { outcome: 'parked' };
    }
    const entry = this.#entry(target.campaignId);
    const attempt = entry?.attempts.get(target.runAttempt);
    const record = attempt?.records.get(target.recipientKey);
    if (!entry || !attempt || !record) return { outcome: 'ignored' };

    const previous = record.state;
    const next = this.#applyStatusTo(attempt, record, update);
    if (next.messageId !== undefined) this.#indexMessage(next.messageId, target);
    const current = attempt.records.get(target.recipientKey) ?? next;
    const completed = this.#completeIfDone(entry, target.runAttempt);
    return {
      outcome: current.state === previous ? 'unchanged' : 'applied',
      campaignId: target.campaignId,
      recipientKey: target.recipientKey,
      state: current.state,
      previous,
      record: structuredClone(current),
      ...(completed ? { completed } : {}),
    };
  }

  async getCounters(campaignId: string): Promise<CampaignCounters | undefined> {
    const entry = this.#entry(campaignId);
    if (!entry) return undefined;
    return { ...(entry.attempts.get(entry.run.runAttempt)?.counters ?? ZERO_COUNTERS) };
  }

  async listRecipients(
    campaignId: string,
    options: ListRecipientsOptions = {},
  ): Promise<ListRecipientsResult> {
    const entry = this.#entry(campaignId);
    const attempt = entry?.attempts.get(entry.run.runAttempt);
    if (!attempt) return { recipients: [] };
    const limit = Math.min(
      STORE_DEFAULTS.maxPageSize,
      Math.max(1, Math.floor(options.limit ?? STORE_DEFAULTS.pageSize)),
    );
    const states = options.states ? new Set<RecipientState>(options.states) : undefined;
    const after = options.cursor;
    const matching = [...attempt.records.values()]
      .filter((r) => (after === undefined || r.key > after) && (!states || states.has(r.state)))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const page = matching.slice(0, limit);
    const last = page.at(-1);
    return {
      recipients: page.map((r) => structuredClone(r)),
      ...(matching.length > limit && last ? { cursor: last.key } : {}),
    };
  }

  async staleClaims(
    campaignId: string,
    claimedBefore: number,
    limit: number = STORE_DEFAULTS.staleLimit,
  ): Promise<ReadonlyArray<RecipientRecord>> {
    const entry = this.#entry(campaignId);
    const attempt = entry?.attempts.get(entry.run.runAttempt);
    if (!attempt) return [];
    return [...attempt.records.values()]
      .filter(
        (r) => r.state === 'sending' && r.claimedAt !== undefined && r.claimedAt < claimedBefore,
      )
      .sort((a, b) => (a.claimedAt ?? 0) - (b.claimedAt ?? 0))
      .slice(0, Math.max(0, limit))
      .map((r) => structuredClone(r));
  }

  async purge(campaignId: string): Promise<boolean> {
    const entry = this.#entry(campaignId);
    if (!entry) return false;
    const { status } = entry.run;
    if (status === 'scheduled' || status === 'running' || status === 'paused') {
      throw new CampaignConflictError(campaignId, status, 'purge');
    }
    this.#delete(campaignId, entry);
    return true;
  }

  /** The campaign's entry, or `undefined` when it does not exist or has expired (and is then removed). */
  #entry(campaignId: string): CampaignEntry | undefined {
    const entry = this.#campaigns.get(campaignId);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= this.#now()) {
      this.#delete(campaignId, entry);
      return undefined;
    }
    return entry;
  }

  #attempt(entry: CampaignEntry, runAttempt: number): AttemptEntry {
    let attempt = entry.attempts.get(runAttempt);
    if (!attempt) {
      attempt = { records: new Map(), counters: ZERO_COUNTERS, finishedPass: 0 };
      entry.attempts.set(runAttempt, attempt);
    }
    return attempt;
  }

  #delete(campaignId: string, entry: CampaignEntry): void {
    for (const attempt of entry.attempts.values()) {
      for (const record of attempt.records.values()) {
        if (record.messageId === undefined) continue;
        if (this.#messages.get(record.messageId)?.campaignId === campaignId) {
          this.#messages.delete(record.messageId);
        }
      }
    }
    this.#campaigns.delete(campaignId);
  }

  #setRun(entry: CampaignEntry, run: RunState, now: number): void {
    entry.run = run;
    if (run.status === 'completed' || run.status === 'cancelled') {
      entry.expiresAt = now + this.#retentionMs;
    }
  }

  /** Store a record and apply its counter deltas. */
  #write(attempt: AttemptEntry, before: RecipientRecord | null, after: RecipientRecord): void {
    attempt.records.set(after.key, after);
    attempt.counters = addCounters(attempt.counters, counterDeltas(before, after));
  }

  #completeIfDone(entry: CampaignEntry, runAttempt: number): RunState | undefined {
    if (entry.run.runAttempt !== runAttempt || entry.run.status !== 'running') return undefined;
    const attempt = entry.attempts.get(runAttempt);
    if (!attempt) return undefined;
    const now = this.#now();
    const next = applyRunTransition(entry.run, { kind: 'complete' }, now, {
      passFinished: attempt.finishedPass === entry.run.pass,
      counters: attempt.counters,
    });
    if (!next) return undefined;
    this.#setRun(entry, next, now);
    return structuredClone(next);
  }

  /** Apply one status to a record through the reducer, and the statuses parked under its message id. */
  #applyStatusTo(
    attempt: AttemptEntry,
    record: RecipientRecord,
    update: StatusUpdate,
  ): RecipientRecord {
    const now = this.#now();
    const state = reduceStatus(record.state, update.status);
    const next: Mutable<RecipientRecord> = { ...record };
    if (state !== record.state) {
      next.state = state;
      delete next.reason;
      if (state === 'read' && next.readAt === undefined) next.readAt = statusTime(update, now);
      if (state === 'failed') {
        next.reason = 'status_failed';
        const error = update.errors?.[0];
        if (error) {
          const message = error.message ?? error.title;
          next.error = {
            code: error.code,
            category: classifyMetaError({ code: error.code }).category,
            ...(message === undefined ? {} : { message }),
          };
        }
      }
    }
    if (next.messageId === undefined) next.messageId = update.messageId;
    if (update.pricing !== undefined) next.pricing = structuredClone(update.pricing);
    if (!sameRecord(record, next)) {
      next.updatedAt = now;
      this.#write(attempt, record, next);
    }
    return attempt.records.get(record.key) ?? next;
  }

  /** Record which recipient a message id belongs to, and apply the statuses parked under it. */
  #indexMessage(messageId: string, ref: RecipientRef): void {
    this.#messages.set(messageId, { ...ref });
    const parked = this.#parked.get(messageId);
    if (!parked) return;
    this.#parked.delete(messageId);
    const now = this.#now();
    const live = parked
      .filter((p) => p.expiresAt > now)
      .sort((a, b) => rank(a.update.status) - rank(b.update.status));
    const attempt = this.#campaigns.get(ref.campaignId)?.attempts.get(ref.runAttempt);
    for (const { update } of live) {
      const record = attempt?.records.get(ref.recipientKey);
      if (attempt && record) this.#applyStatusTo(attempt, record, update);
    }
  }

  #park(update: StatusUpdate): void {
    const now = this.#now();
    for (const [messageId, list] of this.#parked) {
      const live = list.filter((p) => p.expiresAt > now);
      if (live.length === 0) this.#parked.delete(messageId);
      else if (live.length !== list.length) this.#parked.set(messageId, live);
    }
    const list = this.#parked.get(update.messageId) ?? [];
    list.push({ update: structuredClone(update), expiresAt: now + this.#parkedTtlMs });
    this.#parked.set(update.messageId, list);
  }

  #view(entry: CampaignEntry): Campaign {
    const counters = entry.attempts.get(entry.run.runAttempt)?.counters ?? ZERO_COUNTERS;
    return structuredClone({ ...entry.input, run: entry.run, counters: { ...counters } });
  }
}

function rank(status: string): number {
  return DELIVERY_STATUS_RANK[status as DeliveryStatus] ?? 0;
}

/** A status's time in epoch ms: its Unix-seconds `timestamp`, or `fallback` when that is not a number. */
function statusTime(update: StatusUpdate, fallback: number): number {
  const seconds = Number(update.timestamp);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : fallback;
}

function sameRecord(a: RecipientRecord, b: RecipientRecord): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
