import { CloudApiClient } from '@mynakit/cloud-api';
import { startFakeGraphApi } from '@mynakit/cloud-api/testing';
import type { StatusLoop } from '@mynakit/webhooks/simulator';
import { describe, expect, it, vi } from 'vitest';
import { resolveServerSettings } from '../src/config.js';
import { createContext, createLogger, describe as describeError } from '../src/context.js';
import { ToolFailure } from '../src/results.js';
import { createRedactor } from '../src/safety/redact.js';
import { createLogSink } from './support/log-sink.js';
import { APP_SECRET_CANARY, TOKEN_CANARY } from './support/secrets.js';

describe('createLogger', () => {
  it('writes one redacted line per message, with its level', () => {
    const sink = createLogSink();
    const log = createLogger(sink.write, createRedactor([TOKEN_CANARY]));
    log.info('tool send_text ok 12ms');
    log.warn(`token ${TOKEN_CANARY}`);
    log.error('first line\n    at second line');
    expect(sink.lines).toEqual([
      'myna-mcp info: tool send_text ok 12ms',
      'myna-mcp warn: token [redacted]',
      'myna-mcp error: first line | at second line',
    ]);
  });

  it('never lets a failing sink fail the caller', () => {
    const log = createLogger(() => {
      throw new Error('sink down');
    }, createRedactor([]));
    expect(() => log.info('x')).not.toThrow();
  });
});

describe('describe', () => {
  it('gives an error’s stack, or its name and message, or the value as text', () => {
    const error = new Error('boom');
    expect(describeError(error)).toBe(error.stack);
    const bare = new Error('bare');
    Object.defineProperty(bare, 'stack', { value: undefined });
    expect(describeError(bare)).toBe('Error: bare');
    expect(describeError(42)).toBe('42');
  });
});

describe('createContext', () => {
  async function build(options: Parameters<typeof resolveServerSettings>[0]) {
    const graph = await startFakeGraphApi();
    const sink = createLogSink();
    const settings = resolveServerSettings({ ...options, log: sink.write }, process.cwd());
    const client = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      businessAccountId: graph.businessAccountId,
      baseUrl: graph.baseUrl,
    });
    const owned = createContext({
      settings,
      version: '1.2.3',
      root: process.cwd(),
      client,
      graph,
      redactor: createRedactor([settings.accessToken, settings.appSecret]),
      catalog: { tools: [], resources: [], prompts: [] },
    });
    return { ...owned, graph, sink };
  }

  it('shares one client, the gates and a simulator with the client’s ids', async () => {
    const { ctx, close, graph } = await build({
      dryRun: true,
      allowedRecipients: ['15550009999'],
      appSecret: APP_SECRET_CANARY,
    });
    try {
      expect(ctx.mode).toBe('dry_run');
      expect(ctx.version).toBe('1.2.3');
      expect(ctx.gate.active).toBe(0);
      expect(ctx.sendWindow.used).toBe(0);
      const payload = ctx.simulator.build('message.text', { body: 'hi' });
      const value = payload.entry[0]?.changes[0]?.value as {
        metadata: { phone_number_id: string };
        messages: Array<{ from: string }>;
      };
      expect(payload.entry[0]?.id).toBe(graph.businessAccountId);
      expect(value.metadata.phone_number_id).toBe(graph.phoneNumberId);
      expect(value.messages[0]?.from).toBe('15550009999');
      expect(ctx.signingSimulator()).toBe(ctx.simulator);
    } finally {
      await close();
    }
  });

  it('takes the first phone number on the allow list as the simulator’s user, skipping user ids', async () => {
    const mixed = await build({
      dryRun: true,
      allowedRecipients: ['US.abc123', '15550009999', '15550008888'],
      appSecret: APP_SECRET_CANARY,
    });
    try {
      const value = mixed.ctx.simulator.build('message.text', { body: 'hi' }).entry[0]?.changes[0]
        ?.value as { messages: Array<{ from: string }> };
      expect(value.messages[0]?.from).toBe('15550009999');
    } finally {
      await mixed.close();
    }

    const idsOnly = await build({
      dryRun: true,
      allowedRecipients: ['US.abc123'],
      appSecret: APP_SECRET_CANARY,
    });
    try {
      const value = idsOnly.ctx.simulator.build('message.text', { body: 'hi' }).entry[0]?.changes[0]
        ?.value as { messages: Array<{ from: string }> };
      expect(value.messages[0]?.from).toMatch(/^\d{6,20}$/);
      expect(value.messages[0]?.from).not.toContain('US.');
    } finally {
      await idsOnly.close();
    }
  });

  it('refuses to sign without an app secret, naming MYNA_APP_SECRET', async () => {
    const { ctx, close } = await build({ dryRun: true });
    try {
      expect(() => ctx.signingSimulator()).toThrow(ToolFailure);
      expect(() => ctx.signingSimulator()).toThrow('MYNA_APP_SECRET');
      expect(ctx.simulator.build('message.text').object).toBe('whatsapp_business_account');
    } finally {
      await close();
    }
  });

  it('stops the loops, runs the close tasks in reverse, then stops the fake, once', async () => {
    const { ctx, close, graph, sink } = await build({ dryRun: true });
    const order: string[] = [];
    const loop = { stop: vi.fn(async () => order.push('loop')) } as unknown as StatusLoop;
    ctx.loops.set('forward http://127.0.0.1:1/webhook', loop);
    ctx.onClose(() => {
      order.push('first');
    });
    ctx.onClose(() => {
      throw new Error('second failed');
    });
    expect(ctx.closed).toBe(false);
    await Promise.all([close(), close()]);
    expect(ctx.closed).toBe(true);
    expect(order).toEqual(['loop', 'first']);
    expect(ctx.loops.size).toBe(0);
    expect(sink.matching('while closing: Error: second failed')).toHaveLength(1);
    await expect(fetch(graph.baseUrl)).rejects.toThrow();
  });
});
