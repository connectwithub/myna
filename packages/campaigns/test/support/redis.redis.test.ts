import { expect, it } from 'vitest';
import { describeWithRedis, openRedisScope, redisUrl, useRedisScope } from './redis.js';
import { waitFor } from './time.js';

describeWithRedis('Redis test scope', () => {
  const scope = useRedisScope();

  it('connects with the settings BullMQ workers need', async () => {
    const { redis } = scope();
    expect(await redis.ping()).toBe('PONG');
    expect(redis.options.maxRetriesPerRequest).toBeNull();
  });

  it('deletes its own keys on cleanup and leaves every other key alone', async () => {
    const own = await openRedisScope(redisUrl as string);
    const other = scope();
    await own.redis.set(`${own.prefix}:a`, '1');
    await own.redis.hset(`${own.prefix}:c1:run`, 'status', 'running');
    await own.redis.set(`bull:${own.queueName}:id`, '1');
    await other.redis.set(`${other.prefix}:keep`, '1');
    await other.redis.set(`${own.prefix}x:near-miss`, '1');

    expect(await own.ownKeys()).toEqual(
      [`${own.prefix}:a`, `${own.prefix}:c1:run`, `bull:${own.queueName}:id`].sort(),
    );
    await own.cleanup();

    expect(
      await other.redis.exists(
        `${own.prefix}:a`,
        `${own.prefix}:c1:run`,
        `bull:${own.queueName}:id`,
      ),
    ).toBe(0);
    expect(await other.redis.get(`${other.prefix}:keep`)).toBe('1');
    expect(await other.redis.get(`${own.prefix}x:near-miss`)).toBe('1');
    await other.redis.del(`${own.prefix}x:near-miss`);
  });

  it('closes the extra connections it opened', async () => {
    const own = await openRedisScope(redisUrl as string);
    const extra = own.connect();
    await extra.ping();
    await own.cleanup();
    await waitFor(() => extra.status === 'end', {
      timeoutMs: 2000,
      message: 'the connection to end',
    });
  });
});
