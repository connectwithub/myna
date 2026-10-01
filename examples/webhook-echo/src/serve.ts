/**
 * The echo endpoint for a real development number. It listens on 127.0.0.1 for
 * your own tunnel, verifies Meta's signature with your app secret, and replies
 * through the Cloud API with your token.
 *
 * ```bash
 * WHATSAPP_TOKEN=… WHATSAPP_PHONE_NUMBER_ID=… MYNA_APP_SECRET=… WHATSAPP_VERIFY_TOKEN=… \
 *   pnpm --filter ./examples/webhook-echo serve
 * ```
 *
 * Without the variables it lists them and exits 2. It never prints their values.
 */
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { CloudApiClient } from '@mynakit/cloud-api';
import { createEchoServer, WEBHOOK_PATH } from './echo.ts';

/** The variables `serve` needs, and what each one is. */
export const SERVE_VARIABLES = [
  { name: 'WHATSAPP_TOKEN', what: 'access token of the development number' },
  { name: 'WHATSAPP_PHONE_NUMBER_ID', what: 'phone-number id to reply from' },
  { name: 'MYNA_APP_SECRET', what: 'app secret Meta signs webhooks with' },
  { name: 'WHATSAPP_VERIFY_TOKEN', what: 'verify token you gave Meta for the callback URL' },
] as const;

/** The port when `PORT` is not set. */
export const DEFAULT_PORT = 3000;

/** A running endpoint. */
export interface Serving {
  /** The webhook URL on this machine, e.g. `http://127.0.0.1:3000/webhook`. */
  readonly url: string;
  /** Stop listening. */
  close(): Promise<void>;
}

/**
 * Start the endpoint from `env`.
 *
 * @returns The running endpoint, or the exit code 2 when a variable is missing
 * or `PORT` is not a port, after saying which on `error`.
 */
export async function serve(
  env: Readonly<Record<string, string | undefined>>,
  log: (line: string) => void = console.log,
  error: (line: string) => void = console.error,
): Promise<Serving | 2> {
  const missing = SERVE_VARIABLES.filter(({ name }) => (env[name] ?? '') === '');
  const port = env.PORT === undefined || env.PORT === '' ? DEFAULT_PORT : Number(env.PORT);
  const badPort = !Number.isInteger(port) || port < 0 || port > 65_535;
  if (missing.length > 0 || badPort) {
    error('webhook-echo serve needs these environment variables:');
    for (const { name, what } of SERVE_VARIABLES) {
      const state = missing.some((variable) => variable.name === name) ? 'missing' : 'set';
      error(`  ${name.padEnd(26)}${state.padEnd(9)}${what}`);
    }
    error(
      `  ${'PORT'.padEnd(26)}${(badPort ? 'invalid' : 'optional').padEnd(9)}port to listen on, default ${DEFAULT_PORT}`,
    );
    return 2;
  }

  const client = new CloudApiClient({
    accessToken: env.WHATSAPP_TOKEN ?? '',
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID ?? '',
  });
  const echo = createEchoServer({
    client,
    appSecret: env.MYNA_APP_SECRET ?? '',
    verifyToken: env.WHATSAPP_VERIFY_TOKEN ?? '',
    log,
  });
  echo.server.listen(port, '127.0.0.1');
  await once(echo.server, 'listening');
  const url = `http://127.0.0.1:${(echo.server.address() as AddressInfo).port}${WEBHOOK_PATH}`;
  log(`Echo endpoint listening at ${url}`);
  log('Point your tunnel at it and give Meta the public URL as the callback URL.');
  return {
    url,
    close: () =>
      new Promise<void>((resolve) => {
        echo.server.close(() => resolve());
        echo.server.closeAllConnections();
      }),
  };
}

if (import.meta.main) {
  const serving = await serve(process.env);
  if (serving === 2) {
    process.exitCode = 2;
  } else {
    const stop = () => {
      void serving.close();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
}
