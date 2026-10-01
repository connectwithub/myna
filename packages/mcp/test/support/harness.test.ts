import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import type { AnyToolDefinition } from '../../src/registry.js';
import { defineTool } from '../../src/registry.js';
import { outcomeOf, startHarness } from './harness.js';

describe('the harness', () => {
  it('starts a dry run by default and closes it', async () => {
    const harness = await startHarness();
    expect(harness.myna.info.mode).toBe('dry_run');
    expect(harness.graph).toBe(harness.myna.graph);
    expect(harness.client.getProtocolEra()).toBe('modern');
    const outcome = await harness.call('doctor');
    expect(outcome.isError).toBe(false);
    expect(outcome.json).toEqual(outcome.structured);
    expect(harness.logs.matching('tool doctor ok')).toHaveLength(1);
    const baseUrl = harness.graph.baseUrl;
    await harness.close();
    await expect(fetch(baseUrl)).rejects.toThrow();
  });

  it('starts live mode against a fake of its own, with that fake’s options', async () => {
    const harness = await startHarness({
      live: true,
      era: 'legacy',
      fake: { phoneNumberId: '100000000000777' },
    });
    try {
      expect(harness.myna.info).toMatchObject({ mode: 'live', phoneNumberId: '100000000000777' });
      expect(harness.myna.graph).toBeUndefined();
      expect(harness.client.getProtocolEra()).toBe('legacy');
      await harness.call('send_text', { to: '15550001111', body: 'Hi' });
      expect(harness.graph.accepted).toHaveLength(1);
    } finally {
      await harness.close();
    }
    await expect(fetch(harness.graph.baseUrl)).rejects.toThrow();
  });

  it('passes resource and prompt errors through, and serves a given catalog', async () => {
    const tool = defineTool({
      name: 'get_media',
      toolset: 'media',
      title: 'T',
      description: 'D',
      input: z.object({}),
      output: z.object({ n: z.number() }),
      hints: 'read',
      sends: false,
      run: async () => ({ structured: { n: 1 }, summary: 'one' }),
    });
    const harness = await startHarness({
      catalog: { tools: [tool as AnyToolDefinition], resources: [], prompts: [] },
    });
    try {
      expect((await harness.client.listTools()).tools.map((t) => t.name)).toEqual(['get_media']);
      expect((await harness.call('get_media')).structured).toEqual({ mode: 'dry_run', n: 1 });
      // A catalog without resources or prompts declares neither capability.
      await expect(harness.readResource('myna://limits')).rejects.toMatchObject({ code: -32601 });
      await expect(harness.getPrompt('draft_template', {})).rejects.toMatchObject({ code: -32601 });
    } finally {
      await harness.close();
    }
  });

  it('closes its fake when the server refuses to start', async () => {
    await expect(startHarness({ live: true, server: { toolTimeoutMs: 1 } })).rejects.toThrow(
      'toolTimeoutMs',
    );
  });

  it('picks the parts out of a result', () => {
    expect(
      outcomeOf({
        content: [
          { type: 'text', text: 'summary' },
          { type: 'text', text: '{"a":1}' },
        ],
        structuredContent: { a: 1 },
      }),
    ).toMatchObject({ isError: false, summary: 'summary', json: { a: 1 }, structured: { a: 1 } });
    expect(outcomeOf({ content: [], isError: true })).toMatchObject({
      isError: true,
      summary: '',
      json: undefined,
    });
  });
});
