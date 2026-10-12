/**
 * A webhook endpoint that echoes every inbound text: it marks the message read
 * and replies with the same text, quoting the message it answers. It answers
 * the sender by phone number or by business-scoped user id, whichever Meta
 * gives, and follows the status of each reply, the way an application tracks
 * its sends.
 */
import { createServer, type Server } from 'node:http';
import type { CloudApiClient, DeliveryStatus } from '@mynakit/cloud-api';
import { nextStatus, sendTargetOf, toNodeListener, WebhookRouter } from '@mynakit/webhooks';

/** The path the endpoint answers on; every other path gets 404. */
export const WEBHOOK_PATH = '/webhook';

/** What {@link createEchoServer} needs. */
export interface EchoServerOptions {
  /** The client the replies are sent with. */
  readonly client: CloudApiClient;
  /** The app secret Meta (or the simulator) signs webhooks with. */
  readonly appSecret: string;
  /** The verify token of Meta's subscription handshake. */
  readonly verifyToken: string;
  /** Where to report what happens. Default `console.log`. */
  readonly log?: (line: string) => void;
}

/** One inbound text and the reply to it. */
export interface Echo {
  /** The inbound message's id. */
  readonly inboundId: string;
  /** Who sent it: `event.user.key`, the business-scoped user id when Meta sent one, else the phone number. */
  readonly user: string;
  /** What they wrote. */
  readonly text: string;
  /** The reply's message id. */
  readonly replyId: string;
}

/** The echo endpoint, not yet listening, and what it has done so far. */
export interface EchoServer {
  /** A `node:http` server with the router on {@link WEBHOOK_PATH}. Call `listen` on it. */
  readonly server: Server;
  /** Every text answered, in order. */
  readonly echoes: ReadonlyArray<Echo>;
  /** The latest status of each message, folded with `nextStatus`. */
  readonly statuses: ReadonlyMap<string, DeliveryStatus>;
}

/**
 * Build the echo endpoint. On `message.text` it marks the message read, then
 * replies with `sendText` to `sendTargetOf(event.user)`, quoting the message and
 * echoing the text. Status webhooks are
 * folded with `nextStatus`, so a late `sent` never overwrites `read`, and each
 * change is logged.
 */
export function createEchoServer(options: EchoServerOptions): EchoServer {
  const { client } = options;
  const log = options.log ?? console.log;
  const echoes: Echo[] = [];
  const statuses = new Map<string, DeliveryStatus>();

  const router = new WebhookRouter({
    appSecret: options.appSecret,
    verifyToken: options.verifyToken,
    onError: (error, { phase, event }) => {
      const reason = error instanceof Error ? error.message : String(error);
      log(`${phase} problem${event === undefined ? '' : ` with ${event.name}`}: ${reason}`);
    },
  });

  router.on('message.text', async (event) => {
    const { user } = event;
    if (user === undefined) {
      // Meta names every sender by a user id or a phone number; this is a malformed message.
      log(`${event.messageId} names no sender; skipped`);
      return;
    }
    await client.messages.markRead({ messageId: event.messageId });
    log(`marked ${event.messageId} read`);
    // `to` when the phone number is known, else `recipient`: a user with a username
    // may share no phone number, and the business-scoped user id still reaches them.
    const reply = await client.messages.sendText({
      ...sendTargetOf(user),
      body: `You said: ${event.text}`,
      replyTo: event.messageId,
    });
    echoes.push({
      inboundId: event.messageId,
      user: user.key,
      text: event.text,
      replyId: reply.id,
    });
    log(`replied to ${user.key} (${event.messageId}) with ${reply.id}`);
  });

  router.on('status', (event) => {
    const current = statuses.get(event.messageId);
    const next = nextStatus(current, event.status);
    if (next === undefined || next === current) return;
    statuses.set(event.messageId, next);
    log(`${event.messageId} is ${next}`);
  });

  const webhook = toNodeListener(router);
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname === WEBHOOK_PATH) {
      webhook(req, res);
    } else {
      res.writeHead(404).end();
    }
  });
  return { server, echoes, statuses };
}
