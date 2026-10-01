import { CloudApiClient } from '@mynakit/cloud-api';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  acceptedTo,
  callbackDataFor,
  clientOptions,
  distinctCount,
  type FakeGraphApi,
  payloadOf,
  requestsTo,
  sentTo,
  startGraph,
} from './fake-graph.js';

describe('fake Graph API helpers', () => {
  let graph: FakeGraphApi;
  let wa: CloudApiClient;

  beforeAll(async () => {
    graph = await startGraph();
    wa = new CloudApiClient(clientOptions(graph));
  });
  afterAll(() => graph.close());
  beforeEach(() => graph.reset());

  const send = (to: string, callbackData?: string) =>
    wa.messages.sendTemplate({ to, name: 'offer', language: 'en_US', callbackData });

  it('builds client options for the fake with transport retries off', () => {
    expect(clientOptions(graph)).toEqual({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
      retry: false,
    });
    expect(clientOptions(graph, { timeoutMs: 5 })).toMatchObject({ timeoutMs: 5, retry: false });
  });

  it('aims a failure at one recipient, and makes exactly one request for it', async () => {
    graph.failNext(
      { kind: 'meta-error', status: 400, code: 131026 },
      { when: sentTo('15550000002') },
    );
    const results = await Promise.allSettled(
      ['15550000001', '15550000002', '15550000003'].map((to) => send(to)),
    );
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(requestsTo(graph, '15550000002')).toHaveLength(1);
    expect(acceptedTo(graph).sort()).toEqual(['15550000001', '15550000003']);
  });

  it('reads the recipient and callback data of accepted sends', async () => {
    await send('15550000001', 'mc1|c1|1|r1');
    await send('15550000001', 'mc1|c1|1|r1');
    expect(payloadOf(graph.accepted[0] ?? { payload: {} })).toMatchObject({
      to: '15550000001',
      template: { name: 'offer', language: { code: 'en_US' } },
    });
    expect(callbackDataFor(graph, '15550000001')).toBe('mc1|c1|1|r1');
    expect(callbackDataFor(graph, '15550000009')).toBeUndefined();
    expect(distinctCount(acceptedTo(graph))).toBe(1);
    expect(payloadOf({ body: undefined })).toEqual({});
  });
});
