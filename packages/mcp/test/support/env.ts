import { TOKEN_CANARY } from './secrets.js';

/** An environment as `resolveMynaMcpConfig` reads it. */
export type Env = Record<string, string | undefined>;

/** The phone-number id the live helpers use: the fake Graph API's default. */
export const LIVE_PHONE_NUMBER_ID = '100000000000001';

/** A complete live-mode environment: the token canary and a phone-number id, plus `overrides`. */
export function liveEnv(overrides: Env = {}): Env {
  return {
    WHATSAPP_TOKEN: TOKEN_CANARY,
    WHATSAPP_PHONE_NUMBER_ID: LIVE_PHONE_NUMBER_ID,
    ...overrides,
  };
}

/** A dry-run environment, plus `overrides`. */
export function dryRunEnv(overrides: Env = {}): Env {
  return { MYNA_MCP_DRY_RUN: '1', ...overrides };
}
