import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { CloudApiClient } from '@mynakit/cloud-api';
import { type FakeGraphApi, startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { WebhookSimulator } from '@mynakit/webhooks/simulator';
import { afterEach, describe, expect, it } from 'vitest';
import { createEchoServer, type EchoServer, WEBHOOK_PATH } from '../src/echo.ts';
import { SERVE_VARIABLES, serve } from '../src/serve.ts';
import { main, succeeded } from '../src/start.ts';

describe('the start script', () => {
  it('echoes one inbound text, marks it read, and follows the reply to read', async () => {
    const lines: string[] = [];
    const summary = await main({ log: (line) => lines.push(line) });

    expect(succeeded(summary)).toBe(true);
    expect(summary.echo.text).toBe('Hello, echo!');
    expect(summary.echo.replyId).toMatch(/^wamid\./);
    expect(summary.finalStatus).toBe('read');
    expect(summary.readReceipts).toBe(1);
    expect(summary.accepted).toBe(1);
    expect(summary.quoted).toBe(true);

    expect(lines).toContain(
      `Inbound text from ${summary.echo.from}: "Hello, echo!" (${summary.echo.inboundId})`,
    );
    expect(lines).toContain(`Reply message id: ${summary.echo.replyId}`);
    expect(lines).toContain('Reply status: read');
  });
});

describe('createEchoServer', () => {
  const secret = 'echo-test-secret';
  let graph: FakeGraphApi | undefined;
  let echo: EchoServer | undefined;
  afterEach(async () => {
    echo?.server.closeAllConnections();
    echo?.server.close();
    echo = undefined;
    await graph?.close();
    graph = undefined;
  });

  async function start(): Promise<{ url: string; graph: FakeGraphApi; echo: EchoServer }> {
    graph = await startFakeGraphApi();
    const client = new CloudApiClient({
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      baseUrl: graph.baseUrl,
    });
    echo = createEchoServer({ client, appSecret: secret, verifyToken: 'verify', log: () => {} });
    echo.server.listen(0, '127.0.0.1');
    await once(echo.server, 'listening');
    const { port } = echo.server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}${WEBHOOK_PATH}`, graph, echo };
  }

  it('replies to the sender, quoting the message and echoing its text', async () => {
    const { url, graph, echo } = await start();
    const sim = new WebhookSimulator({ appSecret: secret });
    const result = await sim.deliver(
      url,
      sim.build('message.text', { body: 'ping', from: '15550002222' }),
    );
    expect(result.status).toBe(200);

    expect(graph.readReceipts).toHaveLength(1);
    expect(graph.accepted).toHaveLength(1);
    const inboundId = echo.echoes[0]?.inboundId;
    expect(graph.accepted[0]?.payload).toMatchObject({
      to: '15550002222',
      type: 'text',
      text: { body: 'You said: ping' },
      context: { message_id: inboundId },
    });
  });

  it('refuses a webhook signed with another secret, and replies to nothing', async () => {
    const { url, graph } = await start();
    const sim = new WebhookSimulator({ appSecret: 'not-the-secret' });
    const result = await sim.deliver(url, sim.build('message.text', { body: 'forged' }));
    expect(result.status).toBe(401);
    expect(graph.accepted).toHaveLength(0);
    expect(graph.readReceipts).toHaveLength(0);
  });

  it('skips a sender with no phone number', async () => {
    const { url, graph, echo } = await start();
    const sim = new WebhookSimulator({ appSecret: secret });
    const hidden = sim.build('message.text', { from: null, fromUserId: 'US.1234567890' });
    expect((await sim.deliver(url, hidden)).status).toBe(200);
    expect(graph.accepted).toHaveLength(0);
    expect(echo.echoes).toHaveLength(0);
  });

  it('folds statuses so a late sent never overwrites read', async () => {
    const { url, graph, echo } = await start();
    const sim = new WebhookSimulator({ appSecret: secret });
    await sim.deliver(url, sim.build('message.text', { body: 'order' }));
    await sim.loop(graph, url, { order: 'reverse' }).flush();
    const replyId = echo.echoes[0]?.replyId ?? '';
    expect(echo.statuses.get(replyId)).toBe('read');
  });

  it('answers 404 on any other path', async () => {
    const { url } = await start();
    const response = await fetch(new URL('/elsewhere', url), { method: 'POST', body: '{}' });
    expect(response.status).toBe(404);
  });
});

describe('the serve script', () => {
  it('lists the variables it needs and exits 2 without them', async () => {
    const errors: string[] = [];
    const result = await serve(
      {},
      () => {},
      (line) => errors.push(line),
    );
    expect(result).toBe(2);
    for (const { name } of SERVE_VARIABLES) {
      expect(errors.some((line) => line.includes(name) && line.includes('missing'))).toBe(true);
    }
    expect(errors.some((line) => line.includes('PORT'))).toBe(true);
  });

  it('never prints the values it was given', async () => {
    const errors: string[] = [];
    const result = await serve(
      { WHATSAPP_TOKEN: 'EAAsecretvalue1234567890', MYNA_APP_SECRET: 'appsecretvalue', PORT: 'x' },
      () => {},
      (line) => errors.push(line),
    );
    expect(result).toBe(2);
    expect(errors.join('\n')).not.toMatch(/secretvalue/);
  });

  it('listens on 127.0.0.1 with every variable set', async () => {
    const lines: string[] = [];
    const result = await serve(
      {
        WHATSAPP_TOKEN: 'EAAexampletoken1234567890',
        WHATSAPP_PHONE_NUMBER_ID: '100000000000001',
        MYNA_APP_SECRET: 'example-app-secret',
        WHATSAPP_VERIFY_TOKEN: 'example-verify-token',
        PORT: '0',
      },
      (line) => lines.push(line),
    );
    if (result === 2) throw new Error('serve refused a complete environment');
    try {
      expect(result.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/webhook$/);
      const handshake = await fetch(
        `${result.url}?hub.mode=subscribe&hub.verify_token=example-verify-token&hub.challenge=42`,
      );
      expect(await handshake.text()).toBe('42');
      expect(lines.join('\n')).not.toContain('EAAexampletoken');
    } finally {
      await result.close();
    }
  });
});
