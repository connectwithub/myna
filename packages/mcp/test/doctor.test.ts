import { createServer } from 'node:net';
import { DEFAULT_GRAPH_API_VERSION } from '@mynakit/cloud-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DoctorCheck, DoctorReport } from '../src/index.js';
import { findErrorNote } from '../src/knowledge/error-notes.js';
import { DOCTOR_CHECK_IDS, DOCTOR_CHECKS, runDoctor } from '../src/tools/doctor.js';
import { type Harness, type HarnessOptions, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';
import { startWebhookTarget, type WebhookTarget } from './support/webhook-target.js';

let harness: Harness | undefined;
let target: WebhookTarget | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await harness?.close();
  await target?.close();
  harness = undefined;
  target = undefined;
});

async function doctor(
  options: HarnessOptions,
): Promise<DoctorReport & { byId: Map<string, DoctorCheck> }> {
  harness = await startHarness(options);
  const outcome = await harness.call('doctor');
  expect(outcome.isError).toBe(false);
  expectNoSecrets(outcome.result);
  const report = outcome.structured as unknown as DoctorReport;
  return { ...report, byId: new Map(report.checks.map((check) => [check.id, check])) };
}

async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

describe('the doctor check list', () => {
  it('runs every check of the table, in order', () => {
    expect(DOCTOR_CHECKS.map((check) => check.id)).toEqual([...DOCTOR_CHECK_IDS]);
    expect(DOCTOR_CHECK_IDS).toEqual([
      'mode',
      'token',
      'phone_number_id',
      'business_account_id',
      'phone_number',
      'templates',
      'graph_api_version',
      'allow_list',
      'app_secret',
      'webhook_url',
    ]);
  });

  it('reports a check that throws as a failure and logs it', async () => {
    harness = await startHarness();
    const failing = vi
      .spyOn(harness.runtime.ctx.client.phoneNumber, 'get')
      .mockRejectedValue(new Error('boom'));
    const report = await runDoctor(harness.runtime.ctx);
    expect(failing).toHaveBeenCalled();
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === 'phone_number')).toMatchObject({
      status: 'fail',
    });
    expect(harness.logs.matching('doctor check phone_number failed')).toHaveLength(1);
  });
});

describe('doctor in live mode', () => {
  it('passes a correct configuration with GET requests only', async () => {
    target = await startWebhookTarget({ appSecret: 'endpoint-secret' });
    const report = await doctor({
      live: true,
      server: {
        allowedRecipients: ['15550001111'],
        appSecret: 'endpoint-secret',
        webhookUrl: target.url,
      },
    });
    expect(report.mode).toBe('live');
    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.id)).toEqual([...DOCTOR_CHECK_IDS]);
    expect(Object.fromEntries(report.checks.map((check) => [check.id, check.status]))).toEqual({
      mode: 'info',
      token: 'warn',
      phone_number_id: 'pass',
      business_account_id: 'pass',
      phone_number: 'pass',
      templates: 'pass',
      graph_api_version: 'info',
      allow_list: 'pass',
      app_secret: 'pass',
      webhook_url: 'pass',
    });
    expect(report.byId.get('phone_number')?.message).toContain('Myna Test');
    expect(report.byId.get('allow_list')?.message).toBe(
      'The send tools may message 1 recipient on the allow list.',
    );
    const graph = harness?.graph;
    expect(graph?.requests.every((request) => request.method === 'GET')).toBe(true);
    expect(graph?.accepted).toEqual([]);
    expect(graph?.readReceipts).toEqual([]);
  });

  it('suspects a pasted business account id when the phone-number id is unknown (100/33)', async () => {
    const report = await doctor({ live: true, server: { phoneNumberId: '999999999999999' } });
    expect(report.ok).toBe(false);
    expect(report.byId.get('phone_number')).toMatchObject({ status: 'fail' });
    expect(report.byId.get('phone_number')?.hint).toContain('business account id');
  });

  it('calls a token Meta refuses (190) invalid or expired', async () => {
    const report = await doctor({
      live: true,
      fake: { accessToken: TOKEN_CANARY },
      server: { accessToken: 'EAAwrongTokenThatIsLongEnough123' },
    });
    expect(report.byId.get('phone_number')).toMatchObject({ status: 'fail' });
    expect(report.byId.get('phone_number')?.hint).toContain('invalid or has expired');
    expect(report.byId.get('templates')?.status).toBe('fail');
  });

  it.each([
    ['a trailing newline', `${TOKEN_CANARY}\n`],
    ['quotes', `"${TOKEN_CANARY}"`],
    ['only digits', '123456789012345'],
  ])('fails a token with %s, offline', async (_label, token) => {
    const report = await doctor({
      live: true,
      fake: { accessToken: TOKEN_CANARY },
      server: { accessToken: token },
    });
    expect(report.byId.get('token')?.status).toBe('fail');
    expect(report.ok).toBe(false);
  });

  it('passes a token shaped like Meta’s', async () => {
    const report = await doctor({
      live: true,
      fake: { accessToken: TOKEN_CANARY },
      server: { accessToken: TOKEN_CANARY },
    });
    expect(report.byId.get('token')?.status).toBe('pass');
    expect(report.byId.get('phone_number')?.status).toBe('pass');
  });

  it('warns about a missing allow list, a missing app secret and a webhook URL nobody listens on', async () => {
    const report = await doctor({
      live: true,
      server: { webhookUrl: `http://127.0.0.1:${await closedPort()}/webhook` },
    });
    expect(report.byId.get('allow_list')?.status).toBe('warn');
    expect(report.byId.get('allow_list')?.message).toBe(
      'No allow list: the send tools may message any recipient.',
    );
    expect(report.byId.get('allow_list')?.hint).toContain('business-scoped user ids');
    expect(report.byId.get('app_secret')?.status).toBe('warn');
    expect(report.byId.get('webhook_url')).toMatchObject({
      status: 'warn',
      message: 'Nothing is listening at the webhook URL.',
    });
    expect(report.ok).toBe(true);
  });

  it('skips the template checks without a business account id', async () => {
    const report = await doctor({ live: true, server: { businessAccountId: undefined } });
    expect(report.byId.get('business_account_id')?.status).toBe('skip');
    expect(report.byId.get('templates')?.status).toBe('skip');
  });

  it('checks the ids offline before using them', async () => {
    const report = await doctor({
      live: true,
      server: { phoneNumberId: '+1 555 000 1111', businessAccountId: 'abc' },
    });
    expect(report.byId.get('phone_number_id')?.status).toBe('fail');
    expect(report.byId.get('phone_number')?.status).toBe('skip');
    expect(report.byId.get('business_account_id')?.status).toBe('fail');
    expect(report.byId.get('templates')?.status).toBe('skip');
    expect(harness?.graph.requests).toEqual([]);
  });

  it('warns when the business account id equals the phone-number id', async () => {
    const report = await doctor({ live: true, server: { businessAccountId: '100000000000001' } });
    expect(report.byId.get('business_account_id')?.status).toBe('warn');
  });

  it('warns when the Graph API version is not the tested one', async () => {
    const report = await doctor({ live: true, server: { graphApiVersion: 'v1.0' } });
    expect(report.byId.get('graph_api_version')).toMatchObject({ status: 'warn' });
    expect(report.byId.get('graph_api_version')?.message).toContain(DEFAULT_GRAPH_API_VERSION);
  });

  it('gives the error note’s hint for any other code Meta answers with', async () => {
    harness = await startHarness({ live: true });
    harness.graph.failNext({ kind: 'meta-error', status: 400, code: 131031 });
    const report = await runDoctor(harness.runtime.ctx);
    expect(report.checks.find((check) => check.id === 'phone_number')).toEqual({
      id: 'phone_number',
      status: 'fail',
      message: expect.stringContaining('error 131031 (permanent)'),
      hint: findErrorNote(131031)?.hint,
    });
  });

  it('reports an unreachable Graph API', async () => {
    const report = await doctor({
      live: true,
      server: { baseUrl: `http://127.0.0.1:${await closedPort()}` },
    });
    expect(report.byId.get('phone_number')).toMatchObject({
      status: 'fail',
      message: 'The Graph API is unreachable.',
    });
  });
});

describe('doctor with a mixed allow list', () => {
  it('counts phone numbers and business-scoped user ids together', async () => {
    const report = await doctor({
      server: { dryRun: true, allowedRecipients: ['15550001111', 'US.abc123', 'GB.ENT.xyz789'] },
    });
    expect(report.byId.get('allow_list')).toMatchObject({
      status: 'pass',
      message: 'The send tools may message 3 recipients on the allow list.',
    });
  });
});

describe('doctor in a dry run', () => {
  it('passes against the fake, and says it is a dry run', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const report = await doctor({});
    expect(report.mode).toBe('dry_run');
    expect(report.ok).toBe(true);
    expect(report.byId.get('mode')).toMatchObject({ status: 'info' });
    expect(report.byId.get('mode')?.message).toContain('Dry run');
    expect(report.byId.get('phone_number')?.status).toBe('pass');
    expect(report.byId.get('templates')?.status).toBe('pass');
    expect(report.byId.get('allow_list')?.status).toBe('info');
    for (const [input] of spy.mock.calls) {
      expect(new URL(input instanceof Request ? input.url : String(input)).hostname).toBe(
        '127.0.0.1',
      );
    }
  });

  it('skips the token check without a token, with a hint about live mode', async () => {
    const report = await doctor({});
    expect(report.byId.get('token')).toMatchObject({
      status: 'skip',
      hint: 'Live mode needs WHATSAPP_TOKEN.',
    });
    expect(report.byId.get('phone_number_id')?.status).toBe('skip');
  });

  it('checks a configured token and ids offline, without sending them anywhere', async () => {
    const report = await doctor({
      server: {
        dryRun: true,
        accessToken: TOKEN_CANARY,
        phoneNumberId: '+1 555 000 1111',
        allowedRecipients: ['15550001111'],
      },
    });
    expect(report.byId.get('token')?.status).toBe('pass');
    expect(report.byId.get('phone_number_id')?.status).toBe('fail');
    expect(report.byId.get('phone_number')?.status).toBe('pass');
    expect(report.byId.get('allow_list')?.status).toBe('pass');
    expect(report.ok).toBe(false);
    expectNoSecrets(harness?.graph.requests);
  });

  it('reaches a local webhook endpoint with a GET', async () => {
    target = await startWebhookTarget({ appSecret: 'endpoint-secret' });
    const report = await doctor({ server: { dryRun: true, webhookUrl: target.url } });
    expect(report.byId.get('webhook_url')?.status).toBe('pass');
    expect(report.byId.get('webhook_url')?.message).toMatch(/HTTP \d{3}/);
    expect(target.events).toEqual([]);
  });

  it('summarises the outcome in one line', async () => {
    harness = await startHarness({ server: { dryRun: true, phoneNumberId: 'x' } });
    const outcome = await harness.call('doctor');
    expect(outcome.summary).toBe(
      '[dry run] Configuration has problems: phone_number_id failed; 1 warnings. See the hints.',
    );
  });
});
