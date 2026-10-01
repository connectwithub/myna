/**
 * The echo endpoint end to end, with no Meta account. The fake Graph API stands
 * in for Meta and the webhook simulator for Meta's webhooks: one inbound text
 * is delivered, signed, to the endpoint, which marks it read and replies; then
 * the reply's statuses (sent, delivered, read) are delivered the same way.
 *
 * Run it with `pnpm --filter ./examples/webhook-echo start`, after `pnpm build`.
 * It exits 0 when the reply quoted the inbound message and ended `read`.
 */
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { CloudApiClient, type DeliveryStatus } from '@mynakit/cloud-api';
import { startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { WebhookSimulator } from '@mynakit/webhooks/simulator';
import { createEchoServer, type Echo, WEBHOOK_PATH } from './echo.ts';

/** Shared by the simulator and the endpoint; any string works when both sides agree. */
const APP_SECRET = 'webhook-echo-example-secret';
const VERIFY_TOKEN = 'webhook-echo-example-verify-token';
const INBOUND_TEXT = 'Hello, echo!';

/** What {@link main} reports. */
export interface Summary {
  /** The inbound text and the reply to it. */
  readonly echo: Echo;
  /** The reply's status once every status webhook arrived. */
  readonly finalStatus: DeliveryStatus | undefined;
  /** Mark-as-read requests the fake Graph API received. */
  readonly readReceipts: number;
  /** Messages the fake Graph API accepted. */
  readonly accepted: number;
  /** The reply's `context.message_id` is the inbound message's id. */
  readonly quoted: boolean;
}

/** True when the run did everything it should. */
export function succeeded(summary: Summary): boolean {
  return (
    summary.finalStatus === 'read' &&
    summary.readReceipts === 1 &&
    summary.accepted === 1 &&
    summary.quoted
  );
}

/** Deliver one inbound text to the echo endpoint, follow the reply, and report. */
export async function main(
  options: { readonly log?: (line: string) => void } = {},
): Promise<Summary> {
  const log = options.log ?? console.log;
  const graph = await startFakeGraphApi();
  const client = new CloudApiClient({
    accessToken: graph.accessToken,
    phoneNumberId: graph.phoneNumberId,
    baseUrl: graph.baseUrl,
  });
  const echo = createEchoServer({
    client,
    appSecret: APP_SECRET,
    verifyToken: VERIFY_TOKEN,
    log: (line) => log(`  endpoint: ${line}`),
  });
  echo.server.listen(0, '127.0.0.1');
  await once(echo.server, 'listening');
  const url = `http://127.0.0.1:${(echo.server.address() as AddressInfo).port}${WEBHOOK_PATH}`;

  try {
    log(`Fake Graph API at ${graph.baseUrl}; echo endpoint at ${url}`);
    const sim = new WebhookSimulator({ appSecret: APP_SECRET });
    const inbound = await sim.deliver(url, sim.build('message.text', { body: INBOUND_TEXT }));
    if (inbound.status !== 200) throw new Error(`The endpoint answered ${inbound.status}`);

    const echoed = await firstEcho(echo.echoes);
    log(`Inbound text from ${echoed.from}: "${echoed.text}" (${echoed.inboundId})`);
    log(`Reply message id: ${echoed.replyId}`);

    // Meta reports sent, delivered and read as status webhooks; the loop makes them
    // from what the fake accepted and delivers them to the endpoint, in order.
    await sim.loop(graph, url).flush();
    const finalStatus = echo.statuses.get(echoed.replyId);
    log(`Reply status: ${finalStatus ?? 'none'}`);

    const reply = graph.accepted.find((message) => message.id === echoed.replyId);
    const context = (reply?.payload as { context?: { message_id?: string } } | undefined)?.context;
    const summary: Summary = {
      echo: echoed,
      finalStatus,
      readReceipts: graph.readReceipts.length,
      accepted: graph.accepted.length,
      quoted: context?.message_id === echoed.inboundId,
    };
    log(
      `The fake Graph API recorded ${summary.readReceipts} mark-as-read and ${summary.accepted} ` +
        `reply, ${summary.quoted ? 'quoting' : 'not quoting'} the inbound message.`,
    );
    return summary;
  } finally {
    await closeServer(echo.server);
    await graph.close();
  }
}

/** The first echo, once the endpoint has made it: its handler may finish after the 200. */
async function firstEcho(echoes: ReadonlyArray<Echo>): Promise<Echo> {
  for (let waited = 0; waited < 5_000; waited += 20) {
    const echo = echoes[0];
    if (echo !== undefined) return echo;
    await sleep(20);
  }
  throw new Error('The endpoint did not reply within 5 s');
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

if (import.meta.main) {
  try {
    const summary = await main();
    process.exitCode = succeeded(summary) ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
