/**
 * Settings for the webhook recorder, which captures real webhooks from your own
 * Meta test app. It runs only through `pnpm test:live` with these variables set
 * (never commit them):
 *
 *   MYNA_LIVE=1                     run live tests at all
 *   MYNA_RECORD=1                   start the recorder
 *   MYNA_LIVE_APP_SECRET            your app's secret, to verify the signatures
 *   MYNA_LIVE_VERIFY_TOKEN          the verify token set in your app's webhook settings
 *   MYNA_RECORD_PORT                the local port to listen on (default 8787)
 *   MYNA_RECORD_SECONDS             how long to record (default 300)
 *   MYNA_LIVE_ACCESS_TOKEN          optional, with the phone-number id: reply once to
 *   MYNA_LIVE_PHONE_NUMBER_ID       the first inbound text, to record its statuses
 */
export interface LiveEnv {
  /** `MYNA_LIVE=1`. */
  enabled: boolean;
  /** `enabled`, `MYNA_RECORD=1`, and the app secret and verify token are set: run the recorder. */
  record: boolean;
  /** `record`, and the access token and phone-number id are set: answer the first inbound text. */
  reply: boolean;
  /** Empty unless `record`. */
  appSecret: string;
  /** Empty unless `record`. */
  verifyToken: string;
  /** Empty unless `reply`. */
  accessToken: string;
  /** Empty unless `reply`. */
  phoneNumberId: string;
  /** The port the recorder listens on, on 127.0.0.1. */
  port: number;
  /** How long the recorder runs, in seconds. */
  seconds: number;
}

/** Default of `MYNA_RECORD_PORT`. */
export const DEFAULT_RECORD_PORT = 8787;
/** Default of `MYNA_RECORD_SECONDS`. */
export const DEFAULT_RECORD_SECONDS = 300;

/** Read the recorder's variables. Pass an object instead of `process.env` to test it. */
export function readLiveEnv(env: NodeJS.ProcessEnv = process.env): LiveEnv {
  const enabled = env.MYNA_LIVE === '1';
  const appSecret = env.MYNA_LIVE_APP_SECRET ?? '';
  const verifyToken = env.MYNA_LIVE_VERIFY_TOKEN ?? '';
  const accessToken = env.MYNA_LIVE_ACCESS_TOKEN ?? '';
  const phoneNumberId = env.MYNA_LIVE_PHONE_NUMBER_ID ?? '';

  const record = enabled && env.MYNA_RECORD === '1' && appSecret !== '' && verifyToken !== '';
  const reply = record && accessToken !== '' && phoneNumberId !== '';

  return {
    enabled,
    record,
    reply,
    appSecret: record ? appSecret : '',
    verifyToken: record ? verifyToken : '',
    accessToken: reply ? accessToken : '',
    phoneNumberId: reply ? phoneNumberId : '',
    port: positiveInteger(env, 'MYNA_RECORD_PORT', DEFAULT_RECORD_PORT, 65_535),
    seconds: positiveInteger(env, 'MYNA_RECORD_SECONDS', DEFAULT_RECORD_SECONDS),
  };
}

/** A whole number from 1 to `max`, the default when unset, and an error naming the variable otherwise. */
function positiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > max) {
    throw new Error(`${name} must be a whole number from 1 to ${max}`);
  }
  return value;
}
