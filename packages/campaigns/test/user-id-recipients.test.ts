/**
 * Recipients by business-scoped user id, end to end: the runner with its real
 * parts against the fake Graph API, with audiences that mix phone rows and
 * user-id rows.
 */
import type { FakeStoredTemplate } from '@mynakit/cloud-api/testing';
import { afterEach, describe, expect, it } from 'vitest';
import type { Campaign, CampaignRecipient, CampaignRunner } from '../src/index.js';
import { callbackDataFor, payloadOf, requestsTo } from './support/fake-graph.js';
import { type Harness, recipients, startHarness } from './support/harness.js';
import { waitFor } from './support/time.js';

/** A user-id row: `recipient` is `US.u` and `i`, and the key is `u{i}`. */
function userRow(i: number): { recipient: string; key: string } {
  return { recipient: `US.u${i}`, key: `u${i}` };
}

const OFFER: FakeStoredTemplate = {
  id: '900000000000001',
  name: 'offer',
  language: 'en_US',
  status: 'APPROVED',
  category: 'MARKETING',
  components: [{ type: 'BODY', text: 'Hello from {{1}}' }],
};

const LOGIN_CODE: FakeStoredTemplate = {
  id: '900000000000002',
  name: 'login_code',
  language: 'en_US',
  status: 'APPROVED',
  category: 'AUTHENTICATION',
  components: [{ type: 'BODY', text: '{{1}} is your code.' }],
};

async function waitForStatus(
  runner: CampaignRunner,
  campaignId: string,
  status: Campaign['run']['status'],
): Promise<Campaign> {
  return waitFor(
    async () => {
      const campaign = await runner.get(campaignId);
      return campaign?.run.status === status ? campaign : undefined;
    },
    { timeoutMs: 10_000, message: `${campaignId} to be ${status}` },
  );
}

describe('recipients by business-scoped user id', () => {
  let harness: Harness;
  afterEach(() => harness.close());

  it('sends a mixed audience: phone rows by to, user-id rows by recipient', async () => {
    harness = await startHarness();
    const phones = recipients(4);
    const users = [userRow(0), userRow(1), userRow(2)];
    // A user-id row without a key is keyed by the user id, whole.
    const unkeyed: CampaignRecipient = { recipient: 'US.ENT.parent7' };
    harness.setAudience('c1', [...phones, ...users, unkeyed]);
    const runner = harness.createRunner();
    await runner.run();
    await runner.create(harness.campaign('c1'));

    const done = await waitForStatus(runner, 'c1', 'completed');

    expect(done.counters).toMatchObject({ queued: 8, sent: 8, failed: 0, skipped: 0 });
    expect(harness.graph.accepted).toHaveLength(8);
    for (const row of phones) {
      const [request] = requestsTo(harness.graph, row.to);
      expect(request?.body).toMatchObject({ to: row.to });
      expect(request?.body).not.toHaveProperty('recipient');
    }
    for (const row of [...users, { recipient: 'US.ENT.parent7', key: 'US.ENT.parent7' }]) {
      const requests = requestsTo(harness.graph, row.recipient);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.body).toMatchObject({ recipient: row.recipient });
      expect(requests[0]?.body).not.toHaveProperty('to');
      expect(callbackDataFor(harness.graph, row.recipient)).toBe(`mc1|c1|1|${row.key}`);
    }
    const sent = await runner.recipients('c1', { states: ['sent'], limit: 100 });
    expect(sent.recipients.map((r) => r.key).sort()).toEqual(
      ['r0', 'r1', 'r2', 'r3', 'u0', 'u1', 'u2', 'US.ENT.parent7'].sort(),
    );
    // Records hold the key, never the user id beside it.
    for (const record of sent.recipients) {
      expect(Object.values(record)).not.toContain('US.u0');
    }
  });

  it('applies a status with callback data to a user-id recipient', async () => {
    harness = await startHarness();
    const user = userRow(5);
    harness.setAudience('c1', [...recipients(2), user]);
    const runner = harness.createRunner();
    await runner.run();
    await runner.create(harness.campaign('c1'));
    await waitForStatus(runner, 'c1', 'completed');
    const accepted = harness.graph.accepted.find((m) => payloadOf(m).recipient === user.recipient);
    expect(accepted).toBeDefined();

    const result = await runner.applyStatus({
      messageId: accepted?.id ?? 'wamid.missing',
      status: 'delivered',
      timestamp: '1790000000',
      callbackData: callbackDataFor(harness.graph, user.recipient),
    });

    expect(result).toEqual({
      outcome: 'applied',
      campaignId: 'c1',
      recipientKey: user.key,
      state: 'delivered',
    });
    const after = (await runner.get('c1')) as Campaign;
    expect(after.counters).toMatchObject({ queued: 3, sent: 3, delivered: 1 });
  });

  it('fails user-id rows with 131030 on a test number and completes the run', async () => {
    const phones = recipients(3);
    harness = await startHarness({ graph: { allowedRecipients: phones.map((r) => r.to) } });
    const users = [userRow(0), userRow(1)];
    harness.setAudience('c1', [...phones, ...users]);
    const runner = harness.createRunner({ haltAfterFailures: 1 });
    await runner.run();
    await runner.create(harness.campaign('c1'));

    const done = await waitForStatus(runner, 'c1', 'completed');

    expect(done.counters).toMatchObject({ queued: 5, sent: 3, failed: 2 });
    const failed = await runner.recipients('c1', { states: ['failed'] });
    expect(failed.recipients.map((r) => r.key).sort()).toEqual(['u0', 'u1']);
    for (const record of failed.recipients) {
      expect(record).toMatchObject({
        reason: 'rejected',
        error: { code: 131_030, category: 'recipient' },
      });
    }
    for (const row of users) expect(requestsTo(harness.graph, row.recipient)).toHaveLength(1);
  });

  it('fails a user-id row with 131062 for an authentication template, outside the breaker', async () => {
    harness = await startHarness({
      graph: { strictTemplates: true, templates: [OFFER, LOGIN_CODE] },
    });
    const phones = recipients(3);
    const users = [userRow(0), userRow(1), userRow(2)];
    harness.setAudience('c1', [users[0] as CampaignRecipient, ...phones, ...users.slice(1)]);
    // One counted failure would halt the run; recipient failures are not counted.
    const runner = harness.createRunner({ haltAfterFailures: 1 });
    await runner.run();
    await runner.create(
      harness.campaign('c1', {
        template: { name: 'login_code', language: 'en_US', body: ['123456'] },
      }),
    );

    const done = await waitForStatus(runner, 'c1', 'completed');

    expect(done.run.haltReason).toBeUndefined();
    expect(done.counters).toMatchObject({ queued: 6, sent: 3, failed: 3 });
    const sent = await runner.recipients('c1', { states: ['sent'] });
    expect(sent.recipients.map((r) => r.key).sort()).toEqual(['r0', 'r1', 'r2']);
    const failed = await runner.recipients('c1', { states: ['failed'] });
    expect(failed.recipients.map((r) => r.key).sort()).toEqual(['u0', 'u1', 'u2']);
    for (const record of failed.recipients) {
      expect(record).toMatchObject({
        reason: 'rejected',
        error: { code: 131_062, category: 'recipient' },
      });
    }
    expect(harness.graph.accepted.map((m) => payloadOf(m).to).sort()).toEqual(
      phones.map((r) => r.to).sort(),
    );
  });
});
