import { DEFAULT_RETRY_POLICY } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { MYNA_MCP_DEFAULTS } from '../src/index.js';

describe('MYNA_MCP_DEFAULTS', () => {
  it('holds the documented values', () => {
    expect(MYNA_MCP_DEFAULTS).toEqual({
      toolTimeoutMs: 45_000,
      graphTimeoutMs: 15_000,
      graphRetry: { maxAttempts: 2, maxDelayMs: 5_000 },
      maxSendsPerMinute: 30,
      maxConcurrentCalls: 4,
      maxInlineBytes: 2_097_152,
      httpHost: '127.0.0.1',
      httpPort: 8790,
      httpPath: '/mcp',
      httpMaxBodyBytes: 4_194_304,
      httpTokenMinLength: 32,
      listTemplatesMaxItems: 100,
      templatesResourceMaxItems: 250,
      replayMaxFiles: 500,
      replayMaxDelayMs: 5_000,
      shutdownTimeoutMs: 5_000,
    });
  });

  it('lets every Graph call finish, retries included, within the tool timeout', () => {
    const { graphTimeoutMs, graphRetry, toolTimeoutMs } = MYNA_MCP_DEFAULTS;
    const longestCall =
      graphRetry.maxAttempts * graphTimeoutMs +
      (graphRetry.maxAttempts - 1) * graphRetry.maxDelayMs;
    expect(longestCall).toBe(35_000);
    expect(longestCall).toBeLessThan(toolTimeoutMs);
    expect(graphRetry.maxDelayMs).toBeLessThan(DEFAULT_RETRY_POLICY.maxDelayMs);
  });

  it('cannot be changed at runtime', () => {
    expect(Object.isFrozen(MYNA_MCP_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(MYNA_MCP_DEFAULTS.graphRetry)).toBe(true);
  });
});
