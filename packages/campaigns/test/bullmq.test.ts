import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { BullMqCampaignQueue } from '../src/index.js';

/** Options that would reach nothing; every check below fails before a connection opens. */
const nowhere = { connection: { host: '127.0.0.1', port: 1, lazyConnect: true } };

describe('BullMqCampaignQueue without Redis', () => {
  it('refuses a queue name with ":" or none at all', () => {
    expect(() => new BullMqCampaignQueue({ ...nowhere, queueName: 'a:b' })).toThrow(RangeError);
    expect(() => new BullMqCampaignQueue({ ...nowhere, queueName: '' })).toThrow(RangeError);
  });

  it('refuses a connection with a keyPrefix, given as options or as a connection', () => {
    const prefixed = new Redis({ lazyConnect: true, keyPrefix: 'x:' });
    expect(() => new BullMqCampaignQueue({ connection: prefixed })).toThrow(RangeError);
    expect(
      () => new BullMqCampaignQueue({ connection: { ...nowhere.connection, keyPrefix: 'x:' } }),
    ).toThrow(RangeError);
    prefixed.disconnect();
  });

  it('refuses a job id that BullMQ would reject, before adding anything', async () => {
    const queue = new BullMqCampaignQueue(nowhere);
    await expect(
      queue.add([
        { id: 's|c1|1|r1', name: 'send', data: {} },
        { id: 's:c1', name: 'send', data: {} },
      ]),
    ).rejects.toThrow(RangeError);
    await expect(queue.add([{ id: '', name: 'send', data: {} }])).rejects.toThrow(RangeError);
    await queue.close();
  });

  it('refuses a schedule with ":" in its name or a bad interval', async () => {
    const queue = new BullMqCampaignQueue(nowhere);
    await expect(queue.every('a:b', 1000)).rejects.toThrow(RangeError);
    await expect(queue.every('tick', 0)).rejects.toThrow(RangeError);
    await expect(queue.every('tick', Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
    await queue.close();
  });

  it('closes without having connected, and refuses work after close', async () => {
    const queue = new BullMqCampaignQueue(nowhere);
    await queue.close();
    await expect(queue.close()).resolves.toBeUndefined();
    await expect(queue.add([{ id: 'j1', name: 'send', data: {} }])).rejects.toThrow(/closed/);
    await expect(queue.process(async () => ({ kind: 'done' }), { concurrency: 1 })).rejects.toThrow(
      /closed/,
    );
  });
});
