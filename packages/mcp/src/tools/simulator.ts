import * as z from 'zod';
import { defineTool } from '../registry.js';

const pending = async (): Promise<never> => {
  throw new Error('not implemented yet');
};

/** `simulate_event`: build one webhook event and deliver it, signed, to the local endpoint. */
export const simulateEventTool = defineTool({
  name: 'simulate_event',
  toolset: 'simulator',
  title: 'Deliver a simulated webhook',
  description:
    'Build one webhook event with realistic defaults, sign it with the app secret and POST it to the local endpoint (loopback only).',
  input: z.object({}),
  output: z.object({}),
  hints: 'local',
  sends: false,
  run: pending,
});

/** `simulate_build`: build one webhook payload without delivering it. */
export const simulateBuildTool = defineTool({
  name: 'simulate_build',
  toolset: 'simulator',
  title: 'Build a webhook payload',
  description:
    'Build the payload of one webhook event, as Meta would send it, without delivering it.',
  input: z.object({}),
  output: z.object({}),
  hints: 'read-local',
  sends: false,
  run: pending,
});

/** `simulate_replay`: re-sign and deliver recorded webhooks from files under the root. */
export const simulateReplayTool = defineTool({
  name: 'simulate_replay',
  toolset: 'simulator',
  title: 'Replay recorded webhooks',
  description:
    'Re-sign recorded webhooks from a file or directory under the server root and deliver them to the local endpoint, in file-name order.',
  input: z.object({}),
  output: z.object({}),
  hints: 'local',
  sends: false,
  run: pending,
});

/** `simulate_loop`: deliver the statuses of the dry run's accepted sends. */
export const simulateLoopTool = defineTool({
  name: 'simulate_loop',
  toolset: 'simulator',
  title: 'Deliver send statuses',
  description:
    'Dry run only: deliver sent, delivered and read statuses for every message the fake has accepted since the last call, to the local endpoint.',
  input: z.object({}),
  output: z.object({}),
  hints: 'local-idempotent',
  sends: false,
  dryRunOnly: true,
  run: pending,
});

/** The tools of the `simulator` toolset, in `TOOL_NAMES` order. */
export const simulatorTools = [
  simulateEventTool,
  simulateBuildTool,
  simulateReplayTool,
  simulateLoopTool,
] as const;
