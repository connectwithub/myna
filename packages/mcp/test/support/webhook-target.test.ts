import { WebhookSimulator } from '@mynakit/webhooks/simulator';
import { afterEach, describe, expect, it } from 'vitest';
import { startWebhookTarget, type WebhookTarget } from './webhook-target.js';

let target: WebhookTarget | undefined;
afterEach(async () => {
  await target?.close();
  target = undefined;
});

describe('the webhook target', () => {
  it('listens on 127.0.0.1 and records every signed event it receives', async () => {
    target = await startWebhookTarget({ appSecret: 'shared-secret', path: '/hook' });
    expect(new URL(target.url).hostname).toBe('127.0.0.1');
    expect(new URL(target.url).pathname).toBe('/hook');
    const sim = new WebhookSimulator({ appSecret: 'shared-secret' });
    const payload = sim.build('message.text', { body: 'hi' });
    expect((await sim.deliver(target.url, payload)).status).toBe(200);
    expect((await sim.deliver(target.url, payload)).status).toBe(200);
    expect(target.events.map((event) => event.name)).toEqual(['message.text', 'message.text']);
  });

  it('folds each message’s statuses forward only', async () => {
    target = await startWebhookTarget({ appSecret: 'shared-secret' });
    const sim = new WebhookSimulator({ appSecret: 'shared-secret' });
    for (const name of ['status.sent', 'status.read', 'status.delivered'] as const) {
      await sim.deliver(target.url, sim.build(name, { messageId: 'wamid.ONE' }));
    }
    expect(target.statuses.get('wamid.ONE')).toBe('read');
  });

  it('refuses a payload signed with another secret, and records nothing', async () => {
    target = await startWebhookTarget({ appSecret: 'shared-secret' });
    const other = new WebhookSimulator({ appSecret: 'other-secret' });
    expect((await other.deliver(target.url, other.build('message.text'))).status).toBe(401);
    expect(target.events).toEqual([]);
  });
});
