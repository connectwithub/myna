import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DeliveryStatus } from '@mynakit/cloud-api';
import { nextStatus, toNodeListener, type WebhookEvent, WebhookRouter } from '@mynakit/webhooks';

/** A local webhook endpoint for tests: a router on 127.0.0.1 that records what it receives. */
export interface WebhookTarget {
  /** Where to deliver, e.g. `http://127.0.0.1:43123/webhook`. */
  readonly url: string;
  /** Every event the router dispatched, in order. */
  readonly events: ReadonlyArray<WebhookEvent>;
  /** Each message's status, folded with `nextStatus` over every status event. */
  readonly statuses: ReadonlyMap<string, DeliveryStatus>;
  /** Stop listening. */
  close(): Promise<void>;
}

/**
 * Start a `WebhookRouter` behind `toNodeListener` on 127.0.0.1 and a free port.
 * It verifies signatures with `appSecret`, keeps every event (no dedupe), and
 * answers once its handlers have run.
 */
export async function startWebhookTarget(options: {
  readonly appSecret: string;
  readonly verifyToken?: string;
  readonly path?: string;
}): Promise<WebhookTarget> {
  const events: WebhookEvent[] = [];
  const statuses = new Map<string, DeliveryStatus>();
  const router = new WebhookRouter({
    appSecret: options.appSecret,
    verifyToken: options.verifyToken ?? 'test-verify-token',
    dedupe: false,
  });
  router.on('*', (event) => {
    events.push(event);
    if (event.name.startsWith('status.')) {
      const status = event as Extract<
        WebhookEvent,
        { readonly messageId: string; readonly status: string }
      >;
      const folded = nextStatus(statuses.get(status.messageId), status.status);
      if (folded !== undefined) statuses.set(status.messageId, folded);
    }
  });
  const server = createServer(toNodeListener(router));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${options.path ?? '/webhook'}`,
    events,
    statuses,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
