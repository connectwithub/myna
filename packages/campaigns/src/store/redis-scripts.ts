/**
 * The Lua scripts of the Redis campaign store. Each script is one atomic step:
 * a recipient change with its counter deltas, the message-id index, the parked
 * statuses it settles and the completion check; a run write; an enqueue batch;
 * a purge.
 *
 * The tables the scripts decide by (the status reducer, the send-side
 * transitions, which counters each state counts in, status ranks) are not
 * written in Lua by hand: they are generated from `status.ts` and cloud-api
 * when this module loads, so the Redis store and the memory store follow the
 * same tables.
 *
 * Calling convention, shared by every campaign script:
 *
 * - `KEYS`: the campaign's run hash, its stored input, the scheduled set, the
 *   active set, then any keys of the script's own
 * - `ARGV[1..7]`: the campaign id, the campaign's key base
 *   (`{prefix}:{campaignId}`), the retention and the parked-status lifetime in
 *   ms, the message-index and parked-status key prefixes, and the time in epoch
 *   ms (empty: the script reads Redis `TIME`)
 * - `ARGV[8..]`: the script's own arguments. An optional string is sent as
 *   `''` when absent and `'=' .. value` when present.
 *
 * The keys of one run attempt are `{base}:{runAttempt}:{part}`, one per entry of
 * {@link ATTEMPT_KEY_PARTS}. Scripts build those, and the message-index and
 * parked keys of a message id, from the bases they are given, so every key of a
 * script must live on one Redis node: a cluster needs a hash-tagged prefix.
 *
 * Every script returns one JSON string.
 */
import { DELIVERY_STATUS_RANK, DELIVERY_STATUSES } from '@mynakit/cloud-api';
import {
  COUNTED_IN,
  canUpdateRecipient,
  RECIPIENT_STATES,
  reduceStatus,
  SENDABLE_STATES,
  ZERO_COUNTERS,
} from '../status.js';
import type { RecipientUpdate } from './store.js';

/**
 * The keys of one run attempt, each `{prefix}:{campaignId}:{runAttempt}:{part}`:
 *
 * - `progress`: hash of the attempt's counters, and `finishedPass`, the last
 *   pass whose end was recorded
 * - `records`: hash of recipient key to the record, as JSON
 * - `keys`: sorted set of every recipient key, all scored 0, for paging by key
 * - `states`: sorted set of `{state}:{key}`, all scored 0, for paging by state
 * - `claims`: sorted set of the `sending` keys, scored by `claimedAt`
 * - `messages`: set of the message ids recorded in the attempt, so a purge can
 *   remove their index entries
 */
export const ATTEMPT_KEY_PARTS = [
  'progress',
  'records',
  'keys',
  'states',
  'claims',
  'messages',
] as const;

/** The run-hash fields that hold strings; `haltReason` holds JSON, and every other field a number. */
export const RUN_STRING_FIELDS: ReadonlySet<string> = new Set(['status', 'pauseReason']);

/** The send-side target states of {@link RecipientUpdate}. */
const UPDATE_TARGETS: ReadonlyArray<RecipientUpdate['state']> = [
  'sent',
  'retrying',
  'failed',
  'unknown',
  'skipped',
];

/** A Lua literal for a JSON-like value. */
function lua(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `{${value.map(lua).join(', ')}}`;
  if (typeof value === 'object' && value !== null) {
    const fields = Object.entries(value).map(([k, v]) => `[${JSON.stringify(k)}] = ${lua(v)}`);
    return `{${fields.join(', ')}}`;
  }
  throw new TypeError(`No Lua literal for ${String(value)}`);
}

/** `REDUCE[state][status]`: the state a status moves a recipient to, where it moves it. */
function reduceTable(): Record<string, Record<string, string>> {
  const statuses = new Set<string>([...DELIVERY_STATUSES, 'sent', 'delivered', 'read', 'failed']);
  const table: Record<string, Record<string, string>> = {};
  for (const state of RECIPIENT_STATES) {
    const row: Record<string, string> = {};
    for (const status of statuses) {
      const next = reduceStatus(state, status);
      if (next !== state) row[status] = next;
    }
    table[state] = row;
  }
  return table;
}

/** `CAN_UPDATE[target][from]`: the send-side changes allowed, with `''` for no record. */
function updateTable(): Record<string, Record<string, boolean>> {
  const table: Record<string, Record<string, boolean>> = {};
  for (const target of UPDATE_TARGETS) {
    const row: Record<string, boolean> = {};
    for (const from of [null, ...RECIPIENT_STATES]) {
      if (canUpdateRecipient(from, target)) row[from ?? ''] = true;
    }
    table[target] = row;
  }
  return table;
}

const TABLES = `
local COUNTERS = ${lua(Object.keys(ZERO_COUNTERS))}
local COUNTED_IN = ${lua(COUNTED_IN)}
local REDUCE = ${lua(reduceTable())}
local CAN_UPDATE = ${lua(updateTable())}
local SENDABLE_LIST = ${lua([...SENDABLE_STATES])}
local RANK = ${lua(DELIVERY_STATUS_RANK)}
local PARTS = ${lua(ATTEMPT_KEY_PARTS)}
local SENDABLE = {}
for _, state in ipairs(SENDABLE_LIST) do SENDABLE[state] = true end
`;

const LIBRARY = `
local RUN, CAMPAIGN, SCHEDULED, ACTIVE = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local CID, BASE = ARGV[1], ARGV[2]
local RETENTION, PARKED_TTL = tonumber(ARGV[3]), tonumber(ARGV[4])
local MESSAGE_PREFIX, PARKED_PREFIX = ARGV[5], ARGV[6]
${TABLES}

local function arg(i) return ARGV[7 + i] end

-- An optional string argument: '' when absent, '=' .. value when present.
local function opt(value)
  if value == nil or value == '' then return nil end
  return string.sub(value, 2)
end

local function str(n) return string.format('%.17g', n) end

local function redis_ms()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

local NOW = tonumber(ARGV[7]) or redis_ms()
local NOW_S = str(NOW)

local function akey(a, part) return BASE .. ':' .. str(a) .. ':' .. part end

local function run_map()
  local flat = redis.call('HGETALL', RUN)
  local map = {}
  for i = 1, #flat, 2 do map[flat[i]] = flat[i + 1] end
  return map
end

-- Give every key of the campaign the same time to live.
local function expire_all(ttl)
  redis.call('PEXPIRE', RUN, ttl)
  redis.call('PEXPIRE', CAMPAIGN, ttl)
  local attempts = tonumber(redis.call('HGET', RUN, 'runAttempt')) or 0
  for a = 1, attempts do
    for _, part in ipairs(PARTS) do redis.call('PEXPIRE', akey(a, part), ttl) end
  end
end

-- A finished campaign's keys expire together; a key a later write created
-- gets the time the others have left.
local function keep_expiry()
  local ttl = redis.call('PTTL', RUN)
  if ttl > 0 then expire_all(ttl) end
end

local function finish_run()
  redis.call('ZREM', SCHEDULED, CID)
  redis.call('SREM', ACTIVE, CID)
  expire_all(RETENTION)
end

local function load(a, key)
  local raw = redis.call('HGET', akey(a, 'records'), key)
  if not raw then return nil end
  return cjson.decode(raw)
end

local function hmget_all(key, fields)
  local out = {}
  for i = 1, #fields, 500 do
    local chunk = {}
    for j = i, math.min(i + 499, #fields) do chunk[#chunk + 1] = fields[j] end
    local values = redis.call('HMGET', key, unpack(chunk))
    for _, value in ipairs(values) do out[#out + 1] = value end
  end
  return out
end

local function copy(t)
  local c = {}
  for k, v in pairs(t) do c[k] = v end
  return c
end

local function same(x, y)
  if type(x) ~= type(y) then return false end
  if type(x) ~= 'table' then return x == y end
  for k, v in pairs(x) do
    if not same(v, y[k]) then return false end
  end
  for k in pairs(y) do
    if x[k] == nil then return false end
  end
  return true
end

local function counts(rec)
  local c = {}
  if rec then
    for _, name in ipairs(COUNTED_IN[rec.state]) do c[name] = 1 end
    if rec.readAt ~= nil then c.read = 1 end
  end
  return c
end

-- Store a record, apply its counter deltas and keep the indexes. A state set
-- gains the new member before it loses the old one, so it never empties and
-- keeps its time to live.
local function save(a, before, after)
  redis.call('HSET', akey(a, 'records'), after.key, cjson.encode(after))
  local cb, ca = counts(before), counts(after)
  for _, name in ipairs(COUNTERS) do
    local delta = (ca[name] or 0) - (cb[name] or 0)
    if delta ~= 0 then redis.call('HINCRBY', akey(a, 'progress'), name, delta) end
  end
  if not before then redis.call('ZADD', akey(a, 'keys'), 0, after.key) end
  if not before or before.state ~= after.state then
    redis.call('ZADD', akey(a, 'states'), 0, after.state .. ':' .. after.key)
    if before then redis.call('ZREM', akey(a, 'states'), before.state .. ':' .. after.key) end
  end
  if after.state == 'sending' then
    redis.call('ZADD', akey(a, 'claims'), str(after.claimedAt), after.key)
  elseif before and before.state == 'sending' then
    redis.call('ZREM', akey(a, 'claims'), after.key)
  end
end

local function reduce(state, status)
  local row = REDUCE[state]
  return (row and row[status]) or state
end

-- Fold one status into a record through the reducer, and store it if it changed.
local function apply_status_to(a, rec, p)
  local nxt = copy(rec)
  local state = reduce(rec.state, p.status)
  if state ~= rec.state then
    nxt.state = state
    nxt.reason = nil
    if state == 'read' and nxt.readAt == nil then nxt.readAt = p.at or NOW end
    if state == 'failed' then
      nxt.reason = 'status_failed'
      if p.error then nxt.error = p.error end
    end
  end
  if nxt.messageId == nil then nxt.messageId = p.messageId end
  if p.pricing ~= nil then nxt.pricing = p.pricing end
  if not same(rec, nxt) then
    nxt.updatedAt = NOW
    save(a, rec, nxt)
  end
  return nxt
end

-- Record which recipient a message id belongs to, then apply the statuses
-- parked under it that are still live, lowest rank first. The index lives as
-- long as a finished campaign has left, and at most the retention.
local function index_message(mid, a, key)
  local ttl = redis.call('PTTL', RUN)
  if ttl <= 0 then ttl = RETENTION end
  redis.call('SET', MESSAGE_PREFIX .. mid, CID .. '|' .. str(a) .. '|' .. key, 'PX', ttl)
  redis.call('SADD', akey(a, 'messages'), mid)
  local pkey = PARKED_PREFIX .. mid
  local parked = redis.call('LRANGE', pkey, 0, -1)
  if #parked == 0 then return end
  redis.call('DEL', pkey)
  local clock = redis_ms()
  local live = {}
  for i, raw in ipairs(parked) do
    local p = cjson.decode(raw)
    if p.expiresAt > clock then live[#live + 1] = { i = i, p = p } end
  end
  table.sort(live, function(x, y)
    local rx, ry = RANK[x.p.status] or 0, RANK[y.p.status] or 0
    if rx ~= ry then return rx < ry end
    return x.i < y.i
  end)
  for _, entry in ipairs(live) do
    local rec = load(a, key)
    if rec then apply_status_to(a, rec, entry.p) end
  end
end

-- Complete the run when it is running in this attempt, its pass is finished
-- and nothing is pending.
local function complete_if_done(a)
  local r = redis.call('HMGET', RUN, 'status', 'runAttempt', 'pass')
  if r[1] ~= 'running' or tonumber(r[2]) ~= a then return false end
  local p = redis.call('HMGET', akey(a, 'progress'), 'finishedPass', 'queued', 'sent', 'failed', 'unknown', 'skipped')
  local function n(i) return tonumber(p[i]) or 0 end
  if n(1) ~= tonumber(r[3]) then return false end
  if n(2) - n(3) - n(4) - n(5) - n(6) ~= 0 then return false end
  redis.call('HSET', RUN, 'status', 'completed', 'completedAt', NOW_S, 'updatedAt', NOW_S)
  redis.call('HINCRBY', RUN, 'v', 1)
  finish_run()
  return true
end
`;

/** Store a new campaign. Args: the input as JSON, the optional `startAt`. */
const CREATE = `
local status = redis.call('HGET', RUN, 'status')
if status then return cjson.encode({ exists = status }) end
local start_at = opt(arg(2))
redis.call('SET', CAMPAIGN, arg(1))
local fields = { 'status', 'scheduled', 'runAttempt', '0', 'pass', '0', 'limitPauses', '0',
  'failureStreak', '0', 'createdAt', NOW_S, 'updatedAt', NOW_S, 'v', '1' }
if start_at then
  fields[#fields + 1] = 'startAt'
  fields[#fields + 1] = start_at
end
redis.call('HSET', RUN, unpack(fields))
redis.call('ZADD', SCHEDULED, start_at or NOW_S, CID)
return cjson.encode({ run = run_map() })
`;

/** Read the run and the time, for a transition computed by the caller. */
const READ_RUN = `
local run = run_map()
if not run.status then return '{}' end
return cjson.encode({ run = run, now = NOW_S })
`;

/**
 * Write a transition the caller computed, if the run's version is still the
 * one it read. Args: the version, the fields to set (a JSON object of strings),
 * the fields to delete (a JSON array).
 */
const WRITE_RUN = `
local version = redis.call('HGET', RUN, 'v')
if not version then return cjson.encode({ missing = true }) end
if version ~= arg(1) then return cjson.encode({ conflict = true }) end
local flat = {}
for field, value in pairs(cjson.decode(arg(2))) do
  flat[#flat + 1] = field
  flat[#flat + 1] = value
end
if #flat > 0 then redis.call('HSET', RUN, unpack(flat)) end
local removed = cjson.decode(arg(3))
if #removed > 0 then redis.call('HDEL', RUN, unpack(removed)) end
redis.call('HINCRBY', RUN, 'v', 1)
local status = redis.call('HGET', RUN, 'status')
if status == 'running' or status == 'paused' or status == 'halted' then
  redis.call('ZREM', SCHEDULED, CID)
  redis.call('SADD', ACTIVE, CID)
elseif status == 'completed' or status == 'cancelled' then
  finish_run()
end
return cjson.encode({ run = run_map() })
`;

/** The `complete` transition. Args: the optional run attempt it is fenced to. */
const COMPLETE = `
local current = tonumber(redis.call('HGET', RUN, 'runAttempt'))
if not current then return '{}' end
local fence = opt(arg(1))
if fence and tonumber(fence) ~= current then return '{}' end
if complete_if_done(current) then return cjson.encode({ run = run_map() }) end
return '{}'
`;

/** The run, the counters of the current attempt and, when arg 1 is `'1'`, the stored input. */
const GET = `
local run = run_map()
if not run.status then return '{}' end
local a = tonumber(run.runAttempt)
local counters = {}
if a >= 1 then
  local values = redis.call('HMGET', akey(a, 'progress'), unpack(COUNTERS))
  for i, name in ipairs(COUNTERS) do counters[name] = tonumber(values[i]) or 0 end
end
local out = { run = run, counters = counters }
if arg(1) == '1' then out.input = redis.call('GET', CAMPAIGN) end
return cjson.encode(out)
`;

/** One enqueue batch. Args: the run attempt, the pass, then the keys (unique). */
const ENQUEUE = `
local a, pass = tonumber(arg(1)), tonumber(arg(2))
local r = redis.call('HMGET', RUN, 'status', 'runAttempt', 'pass')
if not r[1] or tonumber(r[2]) ~= a or tonumber(r[3]) ~= pass then return '{}' end
if r[1] ~= 'running' and r[1] ~= 'paused' then return '{}' end
local keys, created = {}, 0
for i = 10, #ARGV do
  local key = ARGV[i]
  local rec = load(a, key)
  if not rec then
    save(a, nil, { campaignId = CID, runAttempt = a, key = key, state = 'queued', pass = pass, updatedAt = NOW })
    created = created + 1
    keys[#keys + 1] = key
  elseif SENDABLE[rec.state] then
    rec.pass = pass
    rec.updatedAt = NOW
    redis.call('HSET', akey(a, 'records'), key, cjson.encode(rec))
    keys[#keys + 1] = key
  end
end
keep_expiry()
return cjson.encode({ ok = true, keys = keys, created = created })
`;

/**
 * End a pass. Args: the run attempt, the pass. Answers with each record it
 * skipped and the state it had before.
 */
const FINISH_PASS = `
local a, pass = tonumber(arg(1)), tonumber(arg(2))
local r = redis.call('HMGET', RUN, 'status', 'runAttempt', 'pass')
if not r[1] or tonumber(r[2]) ~= a or tonumber(r[3]) ~= pass then return '{}' end
if r[1] ~= 'running' and r[1] ~= 'paused' and r[1] ~= 'halted' then return '{}' end
local skipped = {}
for _, state in ipairs(SENDABLE_LIST) do
  local members = redis.call('ZRANGEBYLEX', akey(a, 'states'), '[' .. state .. ':', '(' .. state .. ';')
  for _, member in ipairs(members) do
    local key = string.sub(member, #state + 2)
    local rec = load(a, key)
    if rec and SENDABLE[rec.state] and rec.pass < pass then
      local nxt = copy(rec)
      nxt.state = 'skipped'
      nxt.reason = 'not_in_audience'
      nxt.updatedAt = NOW
      save(a, rec, nxt)
      skipped[#skipped + 1] = { previous = rec.state, record = nxt }
    end
  end
end
redis.call('HSET', akey(a, 'progress'), 'finishedPass', str(pass))
local out = { ok = true, skipped = skipped }
if complete_if_done(a) then out.completed = run_map() end
keep_expiry()
return cjson.encode(out)
`;

/** Claim a recipient. Args: the run attempt, the key. */
const CLAIM = `
local a, key = tonumber(arg(1)), arg(2)
if not redis.call('HGET', RUN, 'runAttempt') then return cjson.encode({ outcome = 'missing' }) end
local rec = load(a, key)
if not rec then return cjson.encode({ outcome = 'missing' }) end
if rec.state == 'sending' then return cjson.encode({ outcome = 'in-flight', record = rec }) end
if not SENDABLE[rec.state] then return cjson.encode({ outcome = 'done', record = rec }) end
local nxt = copy(rec)
nxt.state = 'sending'
nxt.claimedAt = NOW
nxt.updatedAt = NOW
save(a, rec, nxt)
keep_expiry()
return cjson.encode({ outcome = 'claimed', record = nxt })
`;

/**
 * A send-side recipient change. Args: the run attempt, the key, the target
 * state, the `from` guard (a JSON array, `''` for no record; or `''` for no
 * guard), the `claimedAt` guard (or `''`), then the optional reason, error
 * (JSON), message id, message status and pass, the failure-streak step
 * (`add`, `reset` or `keep`) and the limit-pauses step (`reset` or `keep`).
 * Resetting `limitPauses` bumps the run's version, because run transitions
 * compute it from a read of the run.
 */
const UPDATE = `
local a, key, target = tonumber(arg(1)), arg(2), arg(3)
local from, claimed_at = arg(4), arg(5)
local reason, err, message_id, message_status, pass = opt(arg(6)), opt(arg(7)), opt(arg(8)), opt(arg(9)), opt(arg(10))
local streak, pauses = arg(11), arg(12)
local r = redis.call('HMGET', RUN, 'runAttempt', 'pass')
if not r[1] or a < 1 or a > tonumber(r[1]) then return '{}' end
local current_attempt = tonumber(r[1])
local rec = load(a, key)
local previous = rec and rec.state or ''
if from ~= '' then
  local allowed = false
  for _, state in ipairs(cjson.decode(from)) do
    if state == previous then allowed = true end
  end
  if not allowed then return '{}' end
end
if claimed_at ~= '' and (not rec or rec.claimedAt ~= tonumber(claimed_at)) then return '{}' end
if not (CAN_UPDATE[target] and CAN_UPDATE[target][previous]) then return '{}' end
local nxt
if not rec then
  nxt = { campaignId = CID, runAttempt = a, key = key, state = target,
    pass = (pass and tonumber(pass)) or tonumber(r[2]), updatedAt = NOW }
else
  nxt = copy(rec)
  nxt.updatedAt = NOW
  if target == 'sent' then nxt.state = reduce(rec.state, 'sent') else nxt.state = target end
end
if target == 'sent' then
  if nxt.messageId == nil and message_id then nxt.messageId = message_id end
  if message_status then nxt.messageStatus = message_status end
end
if nxt.state ~= previous then
  nxt.reason = nil
  if reason then nxt.reason = reason end
end
if err then nxt.error = cjson.decode(err) end
save(a, rec, nxt)
if nxt.messageId ~= nil then index_message(nxt.messageId, a, key) end
if a == current_attempt then
  if streak == 'add' then
    redis.call('HINCRBY', RUN, 'failureStreak', 1)
    redis.call('HSET', RUN, 'updatedAt', NOW_S)
  elseif streak == 'reset' and tonumber(redis.call('HGET', RUN, 'failureStreak')) ~= 0 then
    redis.call('HSET', RUN, 'failureStreak', '0', 'updatedAt', NOW_S)
  end
  if pauses == 'reset' and tonumber(redis.call('HGET', RUN, 'limitPauses')) ~= 0 then
    redis.call('HSET', RUN, 'limitPauses', '0', 'updatedAt', NOW_S)
    redis.call('HINCRBY', RUN, 'v', 1)
  end
end
local out = {
  ok = true,
  previous = previous,
  record = load(a, key),
  failureStreak = tonumber(redis.call('HGET', RUN, 'failureStreak')),
}
if complete_if_done(a) then out.completed = run_map() end
keep_expiry()
return cjson.encode(out)
`;

/**
 * Apply a status to the recipient it names. Args: the run attempt, the key, the
 * status (JSON: `status`, `messageId`, and the optional `at`, `error` and
 * `pricing`).
 */
const APPLY_STATUS = `
local a, key = tonumber(arg(1)), arg(2)
local current_attempt = tonumber(redis.call('HGET', RUN, 'runAttempt'))
if not current_attempt or a < 1 or a > current_attempt then return cjson.encode({ outcome = 'ignored' }) end
local rec = load(a, key)
if not rec then return cjson.encode({ outcome = 'ignored' }) end
local previous = rec.state
local nxt = apply_status_to(a, rec, cjson.decode(arg(3)))
if nxt.messageId ~= nil then index_message(nxt.messageId, a, key) end
local current = load(a, key)
local out = {
  outcome = current.state == previous and 'unchanged' or 'applied',
  previous = previous,
  record = current,
}
if complete_if_done(a) then out.completed = run_map() end
keep_expiry()
return cjson.encode(out)
`;

/** The first `limit` + 1 records of a page. Args: the limit, the optional cursor, then the states (none: all). */
const LIST = `
local a = tonumber(redis.call('HGET', RUN, 'runAttempt'))
if not a or a < 1 then return '{}' end
local limit, cursor = tonumber(arg(1)), opt(arg(2))
local keys = {}
if #ARGV < 10 then
  keys = redis.call('ZRANGEBYLEX', akey(a, 'keys'), cursor and ('(' .. cursor) or '-', '+', 'LIMIT', 0, limit + 1)
else
  for i = 10, #ARGV do
    local state = ARGV[i]
    local min = cursor and ('(' .. state .. ':' .. cursor) or ('[' .. state .. ':')
    local found = redis.call('ZRANGEBYLEX', akey(a, 'states'), min, '(' .. state .. ';', 'LIMIT', 0, limit + 1)
    for _, member in ipairs(found) do keys[#keys + 1] = string.sub(member, #state + 2) end
  end
end
return cjson.encode({ records = hmget_all(akey(a, 'records'), keys) })
`;

/** Records claimed before a time, earliest first. Args: the time, the limit. */
const STALE = `
local a = tonumber(redis.call('HGET', RUN, 'runAttempt'))
if not a or a < 1 then return '{}' end
local keys = redis.call('ZRANGEBYSCORE', akey(a, 'claims'), '-inf', '(' .. arg(1), 'LIMIT', 0, tonumber(arg(2)))
return cjson.encode({ records = hmget_all(akey(a, 'records'), keys) })
`;

/**
 * Delete a finished or halted campaign: every key of every attempt, the keys
 * passed after the first four (found by SCAN), and the message-index entries
 * that point to it.
 */
const PURGE = `
local r = redis.call('HMGET', RUN, 'status', 'runAttempt')
if not r[1] then return cjson.encode({ missing = true }) end
if r[1] == 'scheduled' or r[1] == 'running' or r[1] == 'paused' then
  return cjson.encode({ conflict = r[1] })
end
for a = 1, tonumber(r[2]) or 0 do
  local owner = CID .. '|' .. str(a) .. '|'
  local mids = redis.call('SMEMBERS', akey(a, 'messages'))
  for _, mid in ipairs(mids) do
    local ref = redis.call('GET', MESSAGE_PREFIX .. mid)
    if ref and string.sub(ref, 1, #owner) == owner then redis.call('DEL', MESSAGE_PREFIX .. mid) end
  end
  for _, part in ipairs(PARTS) do redis.call('UNLINK', akey(a, part)) end
end
for i = 5, #KEYS do redis.call('UNLINK', KEYS[i]) end
redis.call('UNLINK', RUN, CAMPAIGN)
redis.call('ZREM', SCHEDULED, CID)
redis.call('SREM', ACTIVE, CID)
return cjson.encode({ purged = true })
`;

/**
 * Park a status for a message id no recipient holds, unless one does by now.
 * Not a campaign script: `KEYS` are the message-index and parked keys, `ARGV`
 * the status (JSON) and its lifetime in ms. Returns the index entry when there
 * is one, and `''` when it parked the status. Parked statuses expire by Redis's
 * clock.
 */
const PARK = `
local ref = redis.call('GET', KEYS[1])
if ref then return ref end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local p = cjson.decode(ARGV[1])
p.expiresAt = now + tonumber(ARGV[2])
redis.call('RPUSH', KEYS[2], cjson.encode(p))
redis.call('PEXPIRE', KEYS[2], ARGV[2])
return ''
`;

/** The scripts of the Redis campaign store, by name, each a complete Lua source. */
export const STORE_SCRIPTS = {
  create: LIBRARY + CREATE,
  readRun: LIBRARY + READ_RUN,
  writeRun: LIBRARY + WRITE_RUN,
  complete: LIBRARY + COMPLETE,
  get: LIBRARY + GET,
  enqueue: LIBRARY + ENQUEUE,
  finishPass: LIBRARY + FINISH_PASS,
  claim: LIBRARY + CLAIM,
  update: LIBRARY + UPDATE,
  applyStatus: LIBRARY + APPLY_STATUS,
  list: LIBRARY + LIST,
  stale: LIBRARY + STALE,
  purge: LIBRARY + PURGE,
  park: PARK,
} as const;

/** The name of one of {@link STORE_SCRIPTS}. */
export type StoreScriptName = keyof typeof STORE_SCRIPTS;
