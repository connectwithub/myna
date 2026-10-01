import { describe, expect, it } from 'vitest';
import { main } from '../src/main.js';

describe('campaign quickstart', () => {
  it('runs a campaign with three sends gone wrong and reports the counters', async () => {
    const lines: string[] = [];
    const summary = await main({
      recipients: 40,
      throughput: 1000,
      log: (line) => lines.push(line),
    });

    // Recipient c7 was refused, c12 failed once and was retried, c21 lost its connection.
    expect(summary.status).toBe('completed');
    expect(summary.failed).toEqual([{ key: 'c7', code: 131026 }]);
    expect(summary.unknown).toEqual(['c21']);
    expect(summary.counters).toEqual({
      queued: 40,
      sent: 38,
      delivered: 38,
      read: 19,
      failed: 1,
      unknown: 1,
      skipped: 0,
    });

    // The fake accepted exactly what the run counts as sent, each recipient once.
    expect(summary.accepted).toBe(38);
    // Delivered messages are charged; the refused recipient is released. Neither the
    // unknown recipient nor a merely sent one settles.
    expect(summary.charged).toBe(38);
    expect(summary.released).toBe(1);

    expect(lines.some((line) => line.startsWith('running:'))).toBe(true);
    expect(lines).toContain('Campaign spring-sale: completed');
    expect(lines.some((line) => line.startsWith('Unknown: c21'))).toBe(true);
  });

  it("paces the sends at the number's throughput", async () => {
    // At 50 per second the bucket holds 5 tokens and refills 45 per second, so the 41
    // requests (40 recipients, one of them twice) take at least (41 - 5) / 45 s.
    const summary = await main({ recipients: 40, throughput: 50, log: () => {} });
    expect(summary.status).toBe('completed');
    expect(summary.elapsedMs).toBeGreaterThanOrEqual(750);
  });

  it('refuses an audience too small to hold the failures', async () => {
    await expect(main({ recipients: 10, log: () => {} })).rejects.toThrow(RangeError);
  });
});
