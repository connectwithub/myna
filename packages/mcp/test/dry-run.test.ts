import { CloudApiClient, MetaApiError } from '@mynakit/cloud-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DRY_RUN_TEMPLATES, startDryRun } from '../src/dry-run.js';
import { resolveMynaMcpConfig } from '../src/index.js';
import { dryRunEnv } from './support/env.js';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, serialise, TOKEN_CANARY } from './support/secrets.js';

let harness: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await harness?.close();
  harness = undefined;
});

describe('the dry run’s seeded templates', () => {
  it('are hello_world, order_update, seasonal_offer and login_code, all en_US and approved', () => {
    expect(
      DRY_RUN_TEMPLATES.map((template) => [
        template.name,
        template.language,
        template.status,
        template.category,
        template.parameter_format,
      ]),
    ).toEqual([
      ['hello_world', 'en_US', 'APPROVED', 'UTILITY', 'POSITIONAL'],
      ['order_update', 'en_US', 'APPROVED', 'UTILITY', 'POSITIONAL'],
      ['seasonal_offer', 'en_US', 'APPROVED', 'MARKETING', 'NAMED'],
      ['login_code', 'en_US', 'APPROVED', 'AUTHENTICATION', 'POSITIONAL'],
    ]);
  });

  it('use no variables, positional variables with a quick reply, and a named variable with a URL button', () => {
    const [hello, order, offer, login] = DRY_RUN_TEMPLATES.map((template) =>
      JSON.stringify(template.components),
    );
    expect(hello).not.toContain('{{');
    expect(order).toContain('{{1}}');
    expect(order).toContain('{{2}}');
    expect(order).toContain('QUICK_REPLY');
    expect(offer).toContain('{{first_name}}');
    expect(offer).toContain('"type":"URL"');
    expect(login).toContain('{{1}}');
    expect(login).toContain('"type":"OTP"');
    expect(login).toContain('"otp_type":"COPY_CODE"');
  });

  it('keep the first three at their indexes, with login_code appended', () => {
    expect(DRY_RUN_TEMPLATES.map((template) => template.name)).toEqual([
      'hello_world',
      'order_update',
      'seasonal_offer',
      'login_code',
    ]);
    expect(DRY_RUN_TEMPLATES.map((template) => template.id)).toEqual([
      '400000000000101',
      '400000000000102',
      '400000000000103',
      '400000000000104',
    ]);
  });
});

describe('startDryRun', () => {
  it('starts a strict fake on 127.0.0.1 and points the client options at it', async () => {
    const wrapped = vi.fn(fetch);
    const { graph, clientOptions } = await startDryRun({ apiVersion: 'v24.0', fetch: wrapped });
    try {
      expect(new URL(graph.baseUrl).hostname).toBe('127.0.0.1');
      expect(clientOptions).toMatchObject({
        accessToken: graph.accessToken,
        phoneNumberId: graph.phoneNumberId,
        businessAccountId: graph.businessAccountId,
        baseUrl: graph.baseUrl,
        apiVersion: 'v24.0',
        timeoutMs: 15_000,
        retry: { maxAttempts: 2, maxDelayMs: 5_000 },
      });
      expect(graph.templates.map((template) => template.name)).toEqual([
        'hello_world',
        'order_update',
        'seasonal_offer',
        'login_code',
      ]);

      const client = new CloudApiClient(clientOptions);
      const accepted = await client.messages.sendTemplate({
        to: '15550001111',
        name: 'hello_world',
        language: 'en_US',
      });
      expect(accepted.id).toMatch(/^wamid\./);
      const refused = await client.messages
        .sendTemplate({ to: '15550001111', name: 'no_such_template', language: 'en_US' })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(MetaApiError);
      expect((refused as MetaApiError).code).toBe(132001);
      expect(wrapped).toHaveBeenCalled();
    } finally {
      await graph.close();
    }
  });

  it('gives each fake its own copy of the seeds', async () => {
    const first = await startDryRun();
    const second = await startDryRun();
    try {
      expect(first.graph.templates).not.toBe(DRY_RUN_TEMPLATES);
      expect(first.graph.templates).toEqual(second.graph.templates);
      expect(first.clientOptions).not.toHaveProperty('fetch');
      expect(first.clientOptions).not.toHaveProperty('apiVersion');
    } finally {
      await first.graph.close();
      await second.graph.close();
    }
  });
});

describe('a server in dry-run mode', () => {
  it('sends nothing beyond 127.0.0.1 and never sends the configured token', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const config = resolveMynaMcpConfig({ env: dryRunEnv({ WHATSAPP_TOKEN: TOKEN_CANARY }) });
    harness = await startHarness({ server: config.options });
    const results = [
      await harness.call('doctor'),
      await harness.call('send_text', { to: '15550001111', body: 'Hello' }),
    ];
    expect(spy).toHaveBeenCalled();
    for (const [input, init] of spy.mock.calls) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.hostname).toBe('127.0.0.1');
      expect(serialise(init?.headers ?? {})).not.toContain(TOKEN_CANARY);
      expect(serialise(init?.body ?? '')).not.toContain(TOKEN_CANARY);
    }
    expectNoSecrets(harness.graph.requests);
    for (const result of results) {
      expect(result.isError).toBe(false);
      expect(result.structured?.mode).toBe('dry_run');
      expect(result.summary.startsWith('[dry run] ')).toBe(true);
      expectNoSecrets(result.result);
    }
  });

  it('reports the dry run in info and exposes the seeded fake', async () => {
    harness = await startHarness();
    expect(harness.myna.info.mode).toBe('dry_run');
    expect(harness.myna.graph).toBeDefined();
    expect(harness.myna.graph?.templates.map((template) => template.name)).toEqual([
      'hello_world',
      'order_update',
      'seasonal_offer',
      'login_code',
    ]);
  });

  it('stops the fake on close', async () => {
    harness = await startHarness();
    const baseUrl = harness.graph.baseUrl;
    await harness.close();
    harness = undefined;
    await expect(fetch(`${baseUrl}/v25.0/100000000000001`)).rejects.toThrow();
  });
});
