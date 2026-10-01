import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

let harness: Harness | undefined;
afterEach(async () => {
  if (harness !== undefined) expectNoSecrets(harness.logs.lines);
  await harness?.close();
  harness = undefined;
});

const live = (options: Parameters<typeof startHarness>[0] = {}) =>
  startHarness({
    live: true,
    ...options,
    fake: { accessToken: TOKEN_CANARY, ...options.fake },
  });

async function call(h: Harness, name: string, args: Record<string, unknown> = {}) {
  const outcome = await h.call(name, args);
  expectNoSecrets(outcome.result);
  return outcome;
}

describe('get_phone_number', () => {
  it('returns the fake’s record in a dry run, with the fields cloud-api asks for by default', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'get_phone_number');
    expect(outcome.isError, outcome.summary).toBe(false);
    const { code_verification_status: _notAskedFor, ...asked } = harness.graph.phoneNumber;
    expect(outcome.structured).toEqual({ mode: 'dry_run', phoneNumber: asked });
    expect(outcome.structured?.phoneNumber).toMatchObject({
      id: harness.graph.phoneNumberId,
      verified_name: 'Myna Test',
      quality_rating: 'GREEN',
    });
    expect(outcome.json).toEqual(outcome.structured);
    expect(outcome.summary).toBe(
      `[dry run] Phone number ${harness.graph.phoneNumberId}: +1 555-000-0000, verified name Myna Test, quality GREEN, messaging limit TIER_250.`,
    );
  });

  it('keeps the fields inside a record that Myna does not model', async () => {
    harness = await live({
      fake: { phoneNumber: { throughput: { level: 'HIGH', burst: 80 } } },
    });
    const outcome = await call(harness, 'get_phone_number');
    expect(outcome.structured).toMatchObject({
      mode: 'live',
      phoneNumber: { throughput: { level: 'HIGH', burst: 80 } },
    });
  });

  it('reads only, with a GET and no body', async () => {
    harness = await live();
    await call(harness, 'get_phone_number');
    expect(harness.graph.requests.map((request) => request.method)).toEqual(['GET']);
    expect(harness.graph.accepted).toEqual([]);
  });

  it('takes no input', async () => {
    harness = await live();
    const { tools } = await harness.client.listTools();
    const schema = tools.find((tool) => tool.name === 'get_phone_number')?.inputSchema;
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
    const refused = await call(harness, 'get_phone_number', { fields: ['status'] });
    expect(refused.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
  });

  it('reports Meta’s refusal of an invalid token as an auth error', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'meta-error', status: 401, code: 190 });
    const outcome = await call(harness, 'get_phone_number');
    expect(outcome.json).toMatchObject({
      error: { kind: 'meta', code: 190, category: 'auth', retryable: false, mode: 'live' },
    });
    expect(outcome.summary).toMatch(/invalid or expired/i);
  });

  it('is a retryable network error when both attempts get no answer', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'drop-connection' }, { times: 2 });
    const outcome = await call(harness, 'get_phone_number');
    expect(outcome.json).toMatchObject({ error: { kind: 'network', retryable: true } });
  });
});

describe('get_business_profile', () => {
  it('returns the fake’s record in a dry run', async () => {
    harness = await startHarness();
    const outcome = await call(harness, 'get_business_profile');
    expect(outcome.isError, outcome.summary).toBe(false);
    expect(outcome.structured).toEqual({
      mode: 'dry_run',
      profile: harness.graph.businessProfile,
    });
    expect(outcome.structured?.profile).toMatchObject({ about: 'Myna test number' });
    expect(outcome.summary.startsWith('[dry run] Business profile fields set: ')).toBe(true);
    expect(outcome.summary).toContain('about');
    expect(outcome.summary).not.toContain('Myna test number');
  });

  it('returns a seeded profile with its websites, live', async () => {
    harness = await live({
      fake: {
        businessProfile: {
          websites: ['https://example.com'],
          email: 'hello@example.com',
          vertical: 'RETAIL',
        },
      },
    });
    const outcome = await call(harness, 'get_business_profile');
    expect(outcome.structured).toMatchObject({
      mode: 'live',
      profile: {
        websites: ['https://example.com'],
        email: 'hello@example.com',
        vertical: 'RETAIL',
      },
    });
  });

  it('takes no input, and reads with a GET', async () => {
    harness = await live();
    const { tools } = await harness.client.listTools();
    const schema = tools.find((tool) => tool.name === 'get_business_profile')?.inputSchema;
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
    const refused = await call(harness, 'get_business_profile', { about: 'changed' });
    expect(refused.isError).toBe(true);
    expect(harness.graph.requests).toEqual([]);
    await call(harness, 'get_business_profile');
    expect(harness.graph.requests.map((request) => request.method)).toEqual(['GET']);
  });

  it('reports Meta’s refusal as a meta error', async () => {
    harness = await live();
    harness.graph.failNext({ kind: 'meta-error', status: 400, code: 100, subcode: 33 });
    const outcome = await call(harness, 'get_business_profile');
    expect(outcome.json).toMatchObject({
      error: {
        kind: 'meta',
        code: 100,
        subcode: 33,
        retryable: false,
        tool: 'get_business_profile',
      },
    });
  });
});

describe('hints', () => {
  it('marks both account tools read only and idempotent', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    for (const name of ['get_phone_number', 'get_business_profile']) {
      expect(tools.find((tool) => tool.name === name)?.annotations, name).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });
    }
  });
});
