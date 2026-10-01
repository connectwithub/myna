import type { ServerRuntime } from '../context.js';
import type { HttpServerHandle, ServeHttpOptions } from '../server.js';

/**
 * Serve Streamable HTTP on a loopback address: stateless JSON responses, with
 * the `Host`, `Origin`, bearer-token and body-size checks before any request
 * reaches the SDK.
 *
 * @param runtime The context to serve and the factory of SDK servers.
 * @param options Where to listen.
 * @throws {ValidationError} for a host that is not loopback, and in live mode
 * without an HTTP token.
 */
export async function serveHttp(
  _runtime: ServerRuntime,
  _options: ServeHttpOptions = {},
): Promise<HttpServerHandle> {
  throw new Error('not implemented yet');
}
