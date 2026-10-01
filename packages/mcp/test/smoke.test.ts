import { afterEach, describe, expect, it } from 'vitest';
import { PROMPT_NAMES, RESOURCE_URIS, TOOL_NAMES } from '../src/index.js';
import { type Harness, startHarness } from './support/harness.js';

describe('a dry-run server over the in-memory transport', () => {
  let harness: Harness | undefined;
  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it.each(['modern', 'legacy'] as const)(
    'lists 30 tools, 5 resources and 2 prompts, and answers doctor (%s era)',
    async (era) => {
      harness = await startHarness({ era });
      const tools = await harness.client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
      expect(tools.tools).toHaveLength(30);

      const resources = await harness.client.listResources();
      expect(resources.resources.map((resource) => resource.uri)).toEqual([...RESOURCE_URIS]);

      const prompts = await harness.client.listPrompts();
      expect(prompts.prompts.map((prompt) => prompt.name)).toEqual([...PROMPT_NAMES]);

      const doctor = await harness.call('doctor');
      expect(doctor.isError).toBe(false);
      expect(doctor.structured).toMatchObject({ mode: 'dry_run', ok: true });
      expect(doctor.summary.startsWith('[dry run] ')).toBe(true);
      expect(harness.client.getProtocolEra()).toBe(era);
    },
  );
});
