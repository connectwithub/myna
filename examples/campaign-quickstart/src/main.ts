/**
 * A campaign from start to finish with no Meta account and no Redis. The fake
 * Graph API stands in for Meta, and the memory store, queue and token bucket
 * stand in for Redis. Three sends are made to go wrong on purpose: one is
 * refused for that recipient, one fails once and is retried, and one loses its
 * connection, which leaves the recipient `unknown`.
 *
 * Run it with `pnpm --filter ./examples/campaign-quickstart start`, after
 * `pnpm build`.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  audienceFromArray,
  type CampaignCounters,
  type CampaignRecipient,
  CampaignRunner,
  MemoryCampaignQueue,
  MemoryCampaignStore,
  MemoryTokenBucket,
  type RunStatus,
} from '@mynakit/campaigns';
import { type RecordedRequest, startFakeGraphApi } from '@mynakit/cloud-api/testing';

const CAMPAIGN_ID = 'spring-sale';

/** The position of the recipient each failure is aimed at. */
const REFUSED = 7;
const FLAKY = 12;
const DROPPED = 21;

/** What {@link main} reports once the campaign has run and its statuses have been applied. */
export interface Summary {
  /** How the run ended. */
  readonly status: RunStatus;
  /** The counters of the run, after the statuses. */
  readonly counters: CampaignCounters;
  /** Messages the fake Graph API accepted. */
  readonly accepted: number;
  /** Recipients the `settle` hook charged. */
  readonly charged: number;
  /** Recipients the `settle` hook released. */
  readonly released: number;
  /** Recipients that failed, with Meta's error code. */
  readonly failed: ReadonlyArray<{ readonly key: string; readonly code: number | undefined }>;
  /** Recipients that may or may not have the message. They are never resent. */
  readonly unknown: ReadonlyArray<string>;
  /** How long the run took, from `create` to its end, in ms. The rate limit sets its floor. */
  readonly elapsedMs: number;
}

/** Options for {@link main}. */
export interface MainOptions {
  /** How many recipients to send to. At least 25. Default 40. */
  readonly recipients?: number;
  /** The number's throughput in messages per second. Default 20, low enough to see the pacing. */
  readonly throughput?: number;
  /** Where progress and the summary go. Default `console.log`. */
  readonly log?: (line: string) => void;
}

/** Recipient `i`, by phone: `to` is `1555000` and `i` padded to four digits, and the key is `c{i}`. */
function recipient(i: number): { to: string; key: string } {
  return { to: `1555000${String(i).padStart(4, '0')}`, key: `c${i}` };
}

/** A `failNext` predicate that matches the send to one recipient. */
function sentTo(to: string): (request: RecordedRequest) => boolean {
  return (request) => (request.body as { to?: unknown } | undefined)?.to === to;
}

/** Recipients that are no longer waiting: sent, failed, unknown or skipped. */
function handled(counters: CampaignCounters): number {
  return counters.sent + counters.failed + counters.unknown + counters.skipped;
}

/** Run the campaign and return what happened. */
export async function main(options: MainOptions = {}): Promise<Summary> {
  const { recipients = 40, throughput = 20, log = console.log } = options;
  if (recipients < 25) throw new RangeError('recipients must be at least 25');

  const graph = await startFakeGraphApi();
  graph.failNext(
    { kind: 'meta-error', status: 400, code: 131026, message: 'Message undeliverable' },
    { when: sentTo(recipient(REFUSED).to) },
  );
  graph.failNext(
    { kind: 'meta-error', status: 500, code: 131000, message: 'Something went wrong' },
    { when: sentTo(recipient(FLAKY).to) },
  );
  graph.failNext({ kind: 'drop-connection' }, { when: sentTo(recipient(DROPPED).to) });

  const audience: CampaignRecipient[] = Array.from({ length: recipients }, (_, i) => recipient(i));
  let charged = 0;
  let released = 0;

  const runner = new CampaignRunner({
    store: new MemoryCampaignStore(),
    queue: new MemoryCampaignQueue(),
    bucket: new MemoryTokenBucket(),
    client: {
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
    },
    audience: () => audienceFromArray(audience),
    rateLimit: { throughput },
    progressIntervalMs: 250,
    hooks: {
      onProgress: ({ status, total, counters }) =>
        log(
          `${status}: ${handled(counters)} of ${total ?? recipients} handled ` +
            `(${counters.sent} sent, ${counters.failed} failed, ${counters.unknown} unknown)`,
        ),
      // Money moves when Meta reports delivery, never when it accepts the message.
      settle: ({ outcome }) => {
        if (outcome === 'delivered') charged += 1;
        else released += 1;
      },
      onError: ({ source, error }) => log(`problem in ${source}: ${String(error)}`),
    },
  });

  try {
    await runner.run();
    const started = Date.now();
    await runner.create({
      id: CAMPAIGN_ID,
      phoneNumberId: graph.phoneNumberId,
      template: { name: 'spring_sale', language: 'en_US', body: ['10%'] },
      audience: { list: 'everyone' },
    });
    while ((await runner.get(CAMPAIGN_ID))?.run.status === 'running') await sleep(50);
    const elapsedMs = Date.now() - started;

    // Meta reports delivery and reads by status webhook. Here the statuses are made up
    // from the messages the fake accepted, with the same fields a webhook carries.
    for (const [index, message] of graph.accepted.entries()) {
      const status = {
        messageId: message.id,
        callbackData: (message.payload as { biz_opaque_callback_data?: string })
          .biz_opaque_callback_data,
        timestamp: String(Math.floor(Date.now() / 1000)),
      };
      await runner.applyStatus({
        ...status,
        status: 'delivered',
        pricing: { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' },
      });
      if (index % 2 === 0) await runner.applyStatus({ ...status, status: 'read' });
    }

    const campaign = await runner.get(CAMPAIGN_ID);
    if (!campaign) throw new Error(`Campaign ${CAMPAIGN_ID} disappeared`);
    const { counters } = campaign;
    const failed = (await runner.recipients(CAMPAIGN_ID, { states: ['failed'] })).recipients.map(
      (r) => ({ key: r.key, code: r.error?.code }),
    );
    const unknown = (await runner.recipients(CAMPAIGN_ID, { states: ['unknown'] })).recipients.map(
      (r) => r.key,
    );

    const summary: Summary = {
      status: campaign.run.status,
      counters,
      accepted: graph.accepted.length,
      charged,
      released,
      failed,
      unknown,
      elapsedMs,
    };
    log('');
    log(`Campaign ${CAMPAIGN_ID}: ${summary.status}`);
    log(
      `${recipients} recipients in ${(elapsedMs / 1000).toFixed(1)} s, ` +
        `paced at ${throughput} messages per second.`,
    );
    for (const [name, count] of Object.entries(counters)) log(`  ${name.padEnd(10)}${count}`);
    log(`Meta accepted ${summary.accepted} messages; charged ${charged}, released ${released}.`);
    for (const { key, code } of failed) log(`Failed: ${key}, Meta error ${code}.`);
    for (const key of unknown) {
      log(`Unknown: ${key}. Meta may or may not have the message; Myna never resends it.`);
    }
    return summary;
  } finally {
    await runner.close();
    await graph.close();
  }
}

if (import.meta.main) {
  const summary = await main();
  process.exitCode = summary.status === 'completed' ? 0 : 1;
}
