import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OutboundMessageSchema } from '../schemas/messages.js';

export interface FakeGraphApiOptions {
  /** Token the fake accepts. Default `"test-access-token"`. */
  accessToken?: string;
  /** Phone-number id the fake owns. Default `"100000000000001"`. */
  phoneNumberId?: string;
  /**
   * Mimic a Meta test number: only these recipients are accepted, others get
   * error 131030. Omit to accept any recipient.
   */
  allowedRecipients?: ReadonlyArray<string>;
  /** Port to bind on 127.0.0.1. Default 0 (any free port). */
  port?: number;
}

/** A queued failure for the next request. */
export type FakeFailure =
  | {
      kind: 'meta-error';
      status: number;
      code: number;
      subcode?: number;
      message?: string;
      details?: string;
      retryAfterSeconds?: number;
    }
  /** A non-JSON error page, as a load balancer would return. */
  | { kind: 'gateway-error'; status: number }
  /** Close the socket without answering. */
  | { kind: 'drop-connection' };

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: unknown;
}

export interface AcceptedMessage {
  id: string;
  phoneNumberId: string;
  payload: unknown;
  acceptedAt: Date;
}

export interface FakeGraphApi {
  /** Pass as `baseUrl` to the client. */
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly phoneNumberId: string;
  /** Every request received, in order. */
  readonly requests: ReadonlyArray<RecordedRequest>;
  /** Messages the fake accepted, in order. */
  readonly accepted: ReadonlyArray<AcceptedMessage>;
  /** Fail the next request (queued; one failure per request). */
  failNext(failure: FakeFailure): void;
  /** Clear recorded requests, accepted messages and queued failures. */
  reset(): void;
  close(): Promise<void>;
}

/**
 * Start an in-process stand-in for the Graph API endpoints Myna uses. It speaks
 * Meta's wire format — the same envelopes, error shapes and codes — so client
 * code can be exercised over real HTTP without a Meta account.
 */
export async function startFakeGraphApi(options: FakeGraphApiOptions = {}): Promise<FakeGraphApi> {
  const accessToken = options.accessToken ?? 'test-access-token';
  const phoneNumberId = options.phoneNumberId ?? '100000000000001';
  const allowed = options.allowedRecipients?.map(normalisePhone);
  const requests: RecordedRequest[] = [];
  const accepted: AcceptedMessage[] = [];
  const failures: FakeFailure[] = [];

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendError(res, 500, { code: 1, message: 'Fake Graph API crashed' });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake.local');
    const raw = await readBody(req);
    const body = parseJson(raw);
    requests.push({ method: req.method ?? 'GET', path: url.pathname, headers: req.headers, body });

    const failure = failures.shift();
    if (failure) return fail(res, failure);

    if (req.headers.authorization !== `Bearer ${accessToken}`) {
      return sendError(res, 401, {
        code: 190,
        type: 'OAuthException',
        message: 'Invalid OAuth access token - Cannot parse access token',
      });
    }

    const match = /^\/v\d+\.\d+\/([^/]+)\/messages$/.exec(url.pathname);
    if (req.method !== 'POST' || !match) {
      return sendError(res, 400, {
        code: 100,
        error_subcode: 33,
        type: 'GraphMethodException',
        message: `Unsupported ${req.method} request.`,
      });
    }
    if (decodeURIComponent(match[1] ?? '') !== phoneNumberId) {
      return sendError(res, 400, {
        code: 100,
        error_subcode: 33,
        type: 'GraphMethodException',
        message: `Unsupported post request. Object with ID '${match[1]}' does not exist.`,
      });
    }

    const parsed = OutboundMessageSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return sendError(res, 400, {
        code: 100,
        type: 'OAuthException',
        message: '(#100) Invalid parameter',
        error_data: {
          messaging_product: 'whatsapp',
          details: issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid parameter',
        },
      });
    }

    const to = normalisePhone(parsed.data.to);
    if (allowed && !allowed.includes(to)) {
      return sendError(res, 400, {
        code: 131030,
        type: 'OAuthException',
        message: '(#131030) Recipient phone number not in allowed list',
        error_data: {
          messaging_product: 'whatsapp',
          details:
            'Recipient phone number not in allowed list: Add recipient phone number to recipient list and try again.',
        },
      });
    }

    const id = `wamid.${randomBytes(24).toString('base64url')}`;
    accepted.push({ id, phoneNumberId, payload: parsed.data, acceptedAt: new Date() });
    sendJson(res, 200, {
      messaging_product: 'whatsapp',
      contacts: [{ input: parsed.data.to, wa_id: to }],
      messages: [{ id }],
    });
  }

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    accessToken,
    phoneNumberId,
    requests,
    accepted,
    failNext: (failure) => {
      failures.push(failure);
    },
    reset: () => {
      requests.length = 0;
      accepted.length = 0;
      failures.length = 0;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function fail(res: ServerResponse, failure: FakeFailure): void {
  switch (failure.kind) {
    case 'drop-connection':
      res.socket?.destroy();
      return;
    case 'gateway-error':
      res.writeHead(failure.status, { 'content-type': 'text/html' });
      res.end('<html><body>Bad gateway</body></html>');
      return;
    case 'meta-error':
      sendError(
        res,
        failure.status,
        {
          code: failure.code,
          ...(failure.subcode === undefined ? {} : { error_subcode: failure.subcode }),
          type: 'OAuthException',
          message: failure.message ?? `(#${failure.code}) Simulated error`,
          ...(failure.details === undefined
            ? {}
            : { error_data: { messaging_product: 'whatsapp', details: failure.details } }),
        },
        failure.retryAfterSeconds,
      );
  }
}

function sendError(
  res: ServerResponse,
  status: number,
  error: Record<string, unknown>,
  retryAfterSeconds?: number,
): void {
  const headers: Record<string, string> = {};
  if (retryAfterSeconds !== undefined) headers['retry-after'] = String(retryAfterSeconds);
  sendJson(
    res,
    status,
    { error: { ...error, fbtrace_id: randomBytes(8).toString('base64url') } },
    headers,
  );
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJson(raw: string): unknown {
  if (raw === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function normalisePhone(value: string): string {
  return value.trim().replace(/^\+/, '');
}
