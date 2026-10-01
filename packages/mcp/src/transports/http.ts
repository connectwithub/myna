import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { format } from 'node:util';
import { ValidationError, type ValidationIssue } from '@mynakit/cloud-api';
import type { ServerRuntime } from '../context.js';
import { MYNA_MCP_DEFAULTS } from '../defaults.js';
import { isLoopbackBindHost, type LoopbackBindHost } from '../safety/loopback.js';
import {
  createMcpHandler,
  isLegacyRequest,
  type McpHandlerRequestOptions,
  type McpHttpHandler,
  toNodeHandler,
  WebStandardStreamableHTTPServerTransport,
} from '../sdk.js';
import type { HttpServerHandle, ServeHttpOptions } from '../server.js';

/**
 * How long requests in flight may run on once `close()` is called, before their
 * connections are cut. It leaves room inside the CLI's shutdown budget.
 */
const DRAIN_MS = 2_000;

/** The hostnames, as a `Host` or `Origin` header spells them, that name this machine. */
const LOOPBACK_HOSTNAMES: Readonly<Record<LoopbackBindHost, ReadonlyArray<string>>> = {
  '127.0.0.1': ['127.0.0.1', 'localhost'],
  '::1': ['[::1]', 'localhost'],
  localhost: ['localhost', '127.0.0.1', '[::1]'],
};

/**
 * Serve Streamable HTTP on a loopback address: stateless JSON responses, with
 * the `Host`, `Origin`, bearer-token and body-size checks before any request
 * reaches the SDK.
 *
 * Requests are checked in this order, and refused with a JSON-RPC error body:
 *
 * 1. the path (404)
 * 2. the method: POST only (405, `allow: POST`)
 * 3. `Host` must name the bound address or `localhost`, with the port (403)
 * 4. `Origin` must be absent, or a loopback origin with the port (403)
 * 5. the bearer token, when one is configured, compared in constant time (401)
 * 6. the body, at most `httpMaxBodyBytes` (413)
 *
 * Each request that passes gets its own SDK server over the shared context, so
 * every client shares one Graph client, one dry-run fake and one send window.
 * Both protocol eras are served statelessly and answered with JSON, never a
 * stream: a 2026-07-28 request goes to the SDK's modern handler, and a 2025-era
 * one (no per-request envelope, as an `initialize` handshake) to a stateless
 * Streamable HTTP transport with JSON responses. No CORS headers are ever
 * sent. Closing the server's context closes the endpoint as well.
 *
 * @param runtime The context to serve and the factory of SDK servers.
 * @param options Where to listen.
 * @returns The endpoint's URL and a `close()` that stops listening, lets
 * requests in flight finish for a moment and then ends every connection.
 * @throws {ValidationError} for a host that is not loopback, a port outside
 * 0–65535 or a path that does not start with `/`; and in live mode without an
 * HTTP token, naming `MYNA_MCP_HTTP_TOKEN`.
 * @throws {Error} when the server is already closed, or the address cannot be
 * bound (for example, a port in use).
 */
export async function serveHttp(
  runtime: ServerRuntime,
  options: ServeHttpOptions = {},
): Promise<HttpServerHandle> {
  const { ctx } = runtime;
  if (ctx.closed) throw new Error('Cannot serve HTTP: the server is closed');
  const host: string = options.host ?? MYNA_MCP_DEFAULTS.httpHost;
  const port = options.port ?? MYNA_MCP_DEFAULTS.httpPort;
  const path = options.path ?? MYNA_MCP_DEFAULTS.httpPath;

  const issues: ValidationIssue[] = [];
  if (!isLoopbackBindHost(host)) {
    issues.push({ path: ['host'], message: 'the HTTP host must be 127.0.0.1, ::1 or localhost' });
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    issues.push({ path: ['port'], message: 'the HTTP port must be an integer from 0 to 65535' });
  }
  if (typeof path !== 'string' || !path.startsWith('/')) {
    issues.push({ path: ['path'], message: 'the HTTP path must start with /' });
  }
  const token = ctx.settings.httpToken;
  if (ctx.mode === 'live' && token === undefined) {
    issues.push({
      path: ['httpToken'],
      message: `HTTP in live mode needs a bearer token: set MYNA_MCP_HTTP_TOKEN (at least ${MYNA_MCP_DEFAULTS.httpTokenMinLength} characters)`,
    });
  }
  if (issues.length > 0 || !isLoopbackBindHost(host)) {
    throw new ValidationError(
      `Cannot serve HTTP: ${issues.map((issue) => issue.message).join('; ')}`,
      issues,
    );
  }

  const maxBodyBytes = MYNA_MCP_DEFAULTS.httpMaxBodyBytes;
  const expectedToken = token === undefined ? undefined : digest(token);
  // The SDK notes on the console that JSON responses drop mid-call notifications (Myna
  // sends none); the note goes to the server log instead, in its format.
  const consoleWarn = console.warn;
  console.warn = (...args: unknown[]) => ctx.log.info(`http: ${format(...args)}`);
  let modern: McpHttpHandler;
  try {
    modern = createMcpHandler(() => runtime.createSdkServer(), {
      legacy: 'reject',
      responseMode: 'json',
      maxRequestBodySize: maxBodyBytes,
      onerror: (error) => ctx.log.warn(`http: ${error.message}`),
    });
  } finally {
    console.warn = consoleWarn;
  }
  const legacy = legacyJsonHandler(runtime, maxBodyBytes);
  const forward = toNodeHandler(
    {
      fetch: async (request, options) =>
        (await isLegacyRequest(request, options?.parsedBody, { maxRequestBodySize: maxBodyBytes }))
          ? legacy(request, options)
          : modern.fetch(request, options),
    },
    {
      maxRequestBodySize: maxBodyBytes,
      onerror: (error) => ctx.log.error(`http: ${error.message}`),
    },
  );

  let boundPort = port;
  let closing: Promise<void> | undefined;
  const hostnames = LOOPBACK_HOSTNAMES[host];

  const allowedHost = (value: string | undefined): boolean =>
    value !== undefined && hostnames.some((name) => value.toLowerCase() === `${name}:${boundPort}`);

  const allowedOrigin = (value: string | undefined): boolean => {
    if (value === undefined) return true;
    let origin: URL;
    try {
      origin = new URL(value);
    } catch {
      return false;
    }
    return (
      (origin.protocol === 'http:' || origin.protocol === 'https:') &&
      ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) &&
      origin.port === String(boundPort)
    );
  };

  const authorised = (header: string | undefined): boolean => {
    if (expectedToken === undefined) return true;
    const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? '');
    const given = digest(match?.[1] ?? '');
    return timingSafeEqual(given, expectedToken) && match !== null;
  };

  const refuse = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    message: string,
    headers: Record<string, string> = {},
  ) => {
    ctx.log.warn(`http: refused a request with ${status}: ${message}`);
    const body = JSON.stringify({ jsonrpc: '2.0', error: { code: -32_000, message }, id: null });
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      ...headers,
    });
    res.end(body);
    // Read and drop whatever body was sent, so a keep-alive connection stays usable.
    req.resume();
  };

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    res.once('close', () => {
      if (closing !== undefined) server.closeIdleConnections();
    });
    if (closing !== undefined) {
      refuse(req, res, 503, 'The server is shutting down', { connection: 'close' });
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== path) return refuse(req, res, 404, 'Not found');
    if (req.method !== 'POST') {
      return refuse(req, res, 405, 'Method not allowed: this endpoint takes POST only', {
        allow: 'POST',
      });
    }
    if (!allowedHost(req.headers.host)) {
      return refuse(req, res, 403, 'Forbidden: the Host header does not name this server');
    }
    if (!allowedOrigin(req.headers.origin)) {
      return refuse(req, res, 403, 'Forbidden: requests from this origin are not accepted');
    }
    if (!authorised(req.headers.authorization)) {
      return refuse(req, res, 401, 'Unauthorized: send the bearer token from MYNA_MCP_HTTP_TOKEN', {
        'www-authenticate': 'Bearer',
      });
    }
    const length = Number(req.headers['content-length'] ?? 0);
    if (!Number.isFinite(length) || length > maxBodyBytes) {
      return refuse(req, res, 413, `Request body too large: at most ${maxBodyBytes} bytes`);
    }
    // The SDK types `method` and `url` as optional without `undefined`; Node's request has both.
    await forward(req as Parameters<typeof forward>[0], res);
  };

  const server = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      ctx.log.error(`http: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        refuse(req, res, 500, 'Internal server error');
      } else {
        res.destroy();
      }
    });
  });
  server.on('error', (error) => ctx.log.error(`http: ${error.message}`));

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      const where = `${host.includes(':') ? `[${host}]` : host}:${port}`;
      const reason =
        error.code === 'EADDRINUSE'
          ? 'the address is in use'
          : error.code === 'EADDRNOTAVAIL'
            ? 'the address is not available on this machine'
            : error.message;
      reject(new Error(`Cannot listen on ${where}: ${reason}`, { cause: error }));
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  boundPort = (server.address() as AddressInfo).port;

  const close = () => {
    closing ??= (async () => {
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const cut = setTimeout(() => server.closeAllConnections(), DRAIN_MS);
      try {
        await stopped;
      } finally {
        clearTimeout(cut);
        await modern.close();
      }
    })();
    return closing;
  };
  ctx.onClose(close);

  const urlHost = host === '::1' ? '[::1]' : host;
  return Object.freeze({ url: `http://${urlHost}:${boundPort}${path}`, close });
}

/**
 * Serve one 2025-era request: a new SDK server from the runtime over a
 * stateless Streamable HTTP transport that answers with JSON instead of a
 * stream. The SDK's own stateless fallback would answer a request with a
 * result in an SSE stream. The server and its transport close once the answer
 * is complete, or when the client goes away first.
 */
function legacyJsonHandler(
  runtime: ServerRuntime,
  maxRequestBodySize: number,
): (request: Request, options?: McpHandlerRequestOptions) => Promise<Response> {
  return async (request, options) => {
    const server = runtime.createSdkServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize,
    });
    let closed = false;
    const teardown = () => {
      if (closed) return;
      closed = true;
      transport.close().catch(() => {});
      server.close().catch(() => {});
    };
    request.signal.addEventListener('abort', teardown, { once: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request, {
        ...(options?.authInfo === undefined ? {} : { authInfo: options.authInfo }),
        ...(options?.parsedBody === undefined ? {} : { parsedBody: options.parsedBody }),
      });
    } finally {
      request.signal.removeEventListener('abort', teardown);
      teardown();
    }
  };
}

/** The SHA-256 of `value`: equal lengths for `timingSafeEqual`, whatever was sent. */
function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}
