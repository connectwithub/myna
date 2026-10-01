import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cliPath, main } from '../src/start.ts';

/** The example starts the built CLI, so it needs `pnpm build` first. */
function builtCli(): string | undefined {
  try {
    const cli = cliPath();
    return existsSync(cli) ? cli : undefined;
  } catch {
    return undefined;
  }
}

const cli = builtCli();
const required = process.env.MYNA_REQUIRE_BUILD === '1';

describe.skipIf(cli === undefined && !required)(
  `the start script${cli === undefined ? ' (skipped: @mynakit/mcp is not built, run pnpm build)' : ''}`,
  () => {
    it('lists 30 tools and answers doctor, send_text, list_templates and simulate_build', async () => {
      const lines: string[] = [];
      const summary = await main({ log: (line) => lines.push(line) });

      expect(summary.failures).toEqual([]);
      expect(summary.tools).toBe(30);
      expect(summary.doctorOk).toBe(true);
      expect(summary.messageId).toMatch(/^wamid\./);
      expect(summary.templates).toEqual(
        expect.arrayContaining(['hello_world', 'order_update', 'seasonal_offer']),
      );

      expect(lines[0]).toBe('The server lists 30 tools, from doctor to simulate_loop.');
      expect(lines.some((line) => line.startsWith('doctor: [dry run] '))).toBe(true);
      expect(lines).toContain(`  message id: ${summary.messageId}`);
      expect(summary.serverLog[0]).toMatch(/serving stdio in dry-run mode/);
    });

    it('reports a call that returns an error result as a failure', async () => {
      const summary = await main({ log: () => {}, to: '15550002222' });
      // The allow list holds one number, so the server refuses this send and sends nothing.
      const refused = summary.failures.filter((failure) => failure.startsWith('send_text: '));
      expect(refused).toHaveLength(1);
      expect(refused[0]).toContain('not on the allow list');
      expect(summary.messageId).toBeUndefined();
    });
  },
);
