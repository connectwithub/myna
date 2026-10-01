---
status: accepted
date: 2026-10-01
supersedes: 0005
---

# Enqueue one job per recipient, in batches

## Context and problem statement

[ADR 0005](0005-campaign-scheduling-model.md) chose atomic claims, run attempts and BullMQ job schedulers over leader election. Those choices stand. Designing the campaign runner in detail showed three points of that record that do not hold:

- **Batch jobs with a checkpoint.** It enqueues one job per batch of a few hundred recipients, each batch recording the last recipient sent so that a retried batch resumes mid-way. A batch job has to rebuild, for each recipient inside it, what BullMQ already does for each job: a retry after Meta's `Retry-After`, a backoff for one recipient's pair limit, attempt counting, delays, and redelivery after a crash. And a checkpoint written after a send can be lost with the process, so the guarantee against a second send has to come from a per-recipient record anyway.
- **Run attempts on resume.** It says that starting and resuming both go through the claim that increments `runAttempt`, and also that resume continues the same attempt. Both cannot be true.
- **`attemptsMade`.** It says BullMQ increments `attemptsMade` before the processor runs. In BullMQ 6, `attemptsMade` counts finished attempts that failed: it is 0 while the first attempt runs, and moving a job to delayed with `DelayedError`, or delivering it again after a stall, does not change it. A final-attempt check written for the old reading is off by one.

## Decision drivers

- At most one message accepted by Meta per recipient per run attempt, with any number of instances
- Per-recipient retries and backoff, without a second scheduler inside a job
- Bounded Redis use, whatever the audience size
- One meaning of "attempt" across the store, job ids and callback data

## Considered options

- One job per batch of recipients, with a checkpoint (ADR 0005)
- One job per recipient, added one at a time
- **One job per recipient, added with `addBulk` once per batch read from the audience**

## Decision outcome

Chosen: **one job per recipient, added in batches**. This record supersedes ADR 0005's points on batch jobs, checkpoints and `attemptsMade`; the rest of ADR 0005 stands.

- **Jobs.** An enqueuer job reads the audience in batches of `batchSize`, asks the store which recipients still need a send, and adds one send job per recipient with `addBulk`. Send job ids are `s|{campaignId}|{runAttempt}|{recipientKey}` and enqueuer job ids `e|{campaignId}|{runAttempt}|{pass}`. Campaign ids and recipient keys are restricted to alphabets without `:`, which BullMQ forbids in ids, and without `|`, which only separates the parts. Jobs are removed when they finish, so an id blocks a duplicate only while its job waits or runs.
- **The recipient record, not the job, guarantees one send.** A job sends only after it moves the recipient from `queued` or `retrying` to `sending` in one conditional write. The only way back from `sending` is an error object from Meta, which means Meta rejected the request. A job that finds the recipient already `sending` records it `unknown` and never sends. No checkpoint is needed: the records are the checkpoint.
- **Attempt and pass.** `runAttempt` goes up by one only when a run starts, and appears in every job id, record and callback data. Resume keeps the attempt and increments a separate `pass`. The enqueuer of the new pass reads the audience from the start, adds jobs for recipients that are new or still `queued` or `retrying`, and leaves every other recipient alone; at the end of the pass, `queued` and `retrying` recipients it did not see are skipped.
- **Attempts in BullMQ.** `attemptsMade` is the number of finished attempts that failed, so the running attempt is the last one when `attemptsMade + 1 >= attempts`. One tested helper computes it. BullMQ's retries serve only errors whose action is to retry; waiting for a token, a rate-limit pause and shutdown move the job to delayed without spending an attempt.
- **Backpressure.** At most `maxOutstanding` recipients new to the attempt are pending at once (default 2,000), so Redis holds a bounded number of jobs.

Batch jobs with a checkpoint were rejected because they rebuild inside a job the retry, delay and redelivery machinery that BullMQ already provides per job, and still need per-recipient records to be safe. Adding jobs one at a time was rejected because one Redis round trip per recipient makes enqueueing a large audience slow; `addBulk` gives per-recipient jobs at the cost of batches.

### Consequences

- Good: a send is the unit BullMQ retries, delays and delivers again, so `Retry-After`, the per-recipient pair-limit backoff and attempt counting need no code of their own.
- Good: worker concurrency gives the requests in flight that a number's throughput needs, with no pool inside a job.
- Good: wherever a process dies, each recipient is left in a state that says what happens next, and none of those states leads to a second send.
- Bad: Redis holds one job per pending recipient. `maxOutstanding` bounds it.
- Bad: every send costs a claim and an outcome write in the store, besides BullMQ's own writes.

## More information

- BullMQ: "Job Ids" (custom ids, duplicates and removed jobs), "Retrying failing jobs" (custom backoff strategies), "Process Step jobs" (`moveToDelayed`, `DelayedError`, and `attemptsMade` not moving on these exits) and the `Job` class reference.
- Meta: "Throughput" and "Error codes" (130429 for the number's throughput; 131056 for the pair limit, retried after 4^X seconds).
