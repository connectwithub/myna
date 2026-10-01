---
status: superseded by 0007
date: 2026-10-01
---

# Schedule campaigns with atomic claims and run attempts instead of leader election

## Context and problem statement

`@mynakit/campaigns` runs inside the application's own processes, usually more than one instance behind a load balancer. Scheduled and recurring campaigns must start exactly once, survive instance restarts, and support pause, resume and cancel mid-run, all without sending any recipient a message twice.

## Decision drivers

- Correct with N instances and no extra infrastructure beyond Redis, which BullMQ already needs
- Exactly-once start per run; at-most-once send per recipient per run
- Resume continues an interrupted run, sending only to recipients not yet sent
- Behaviour when Redis is unavailable is defined, not accidental

## Considered options

1. Leader election, with one instance owning the scheduler
2. A distributed lock around each scheduler tick
3. **BullMQ job schedulers for the tick, plus atomic claims and deterministic job ids**

## Decision outcome

Chosen: **option 3**.

- **Tick.** One BullMQ job scheduler, deduplicated by key, fires the "find due campaigns" job, so only one instance runs each tick. No hand-rolled lock.
- **Atomic claim.** A run starts only through a single conditional update in the application's store, behind the `CampaignStore` interface: move to `processing` only if the status is still startable, and increment `runAttempt` in the same write. The caller whose update matched owns the run. Starting, scheduling and resuming all go through it. A second click gets a typed conflict.
- **Run attempt in every key.** `runAttempt` only increases. It appears in:
  - the run job id
  - every batch job id, alongside a batch index that also only increases
  - per-recipient idempotency keys (`campaign:attempt:recipient`)
  - progress counters

  Re-enqueued work is deduplicated by BullMQ and can never collide with an old run.
- **Batches.** The audience is an async iterator with `count()`. Recipients are enqueued in batches of a few hundred, each batch carrying everything it needs to send. Batches checkpoint the last recipient sent so a retry resumes mid-batch.
- **Halt flag.** Account-level errors (template paused, token expired, account locked) set a per-run flag that each batch checks before every recipient. Manual pause sets the same flag.
- **Resume.** Resume continues the same attempt: it re-reads the audience and enqueues only recipients without a send record. Cancel is terminal.
- **Redis down.** The scheduler skips the tick, and rate limiting falls back to an in-process bucket rather than sending unpaced. A missed tick is harmless; a double run or a burst that damages the number's quality rating is not.

Option 1 needs lease renewal and fencing tokens and still needs idempotent work underneath. Option 2 adds a lock that BullMQ's schedulers make redundant, and it has to choose what to do when the lock store is down anyway.

### Consequences

- Good: correctness rests on two primitives, a conditional update and a deterministic id, which are each testable alone.
- Good: any number of instances, no coordinator.
- Bad: the application's store must support a conditional update (compare-and-set). All mainstream databases do; the in-memory store used in tests does too.
- Bad: the run attempt makes keys longer and must be threaded through every job.

## More information

BullMQ increments `attemptsMade` before the processor runs, so "is this the final attempt?" has a single tested helper.
