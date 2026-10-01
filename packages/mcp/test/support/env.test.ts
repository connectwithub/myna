import { describe, expect, it } from 'vitest';
import { resolveMynaMcpConfig } from '../../src/index.js';
import { dryRunEnv, LIVE_PHONE_NUMBER_ID, liveEnv } from './env.js';
import { TOKEN_CANARY } from './secrets.js';

describe('environment helpers', () => {
  it('build a live environment that resolves, with overrides', () => {
    expect(liveEnv()).toEqual({
      WHATSAPP_TOKEN: TOKEN_CANARY,
      WHATSAPP_PHONE_NUMBER_ID: LIVE_PHONE_NUMBER_ID,
    });
    expect(resolveMynaMcpConfig({ env: liveEnv() }).options.dryRun).toBe(false);
    expect(liveEnv({ WHATSAPP_TOKEN: undefined }).WHATSAPP_TOKEN).toBeUndefined();
  });

  it('build a dry-run environment that resolves, with overrides', () => {
    expect(dryRunEnv({ MYNA_APP_SECRET: 's' })).toEqual({
      MYNA_MCP_DRY_RUN: '1',
      MYNA_APP_SECRET: 's',
    });
    expect(resolveMynaMcpConfig({ env: dryRunEnv() }).options.dryRun).toBe(true);
  });
});
