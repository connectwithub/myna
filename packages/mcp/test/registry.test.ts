import { MetaApiError, ValidationError } from '@mynakit/cloud-api';
import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod';
import { DEFAULT_CATALOG } from '../src/catalog.js';
import type { Catalog } from '../src/context.js';
import {
  createMynaMcpServer,
  PROMPT_NAMES,
  RESOURCE_URIS,
  TOOL_NAMES,
  TOOLSETS,
} from '../src/index.js';
import {
  type AnyToolDefinition,
  callTool,
  definePrompt,
  defineResource,
  defineTool,
  enabledResources,
  enabledTools,
  HINTS,
  type HintProfile,
} from '../src/registry.js';
import { ToolFailure, toSendResult } from '../src/results.js';
import { startServer } from '../src/server.js';
import { type Harness, startHarness } from './support/harness.js';
import { expectNoSecrets, TOKEN_CANARY } from './support/secrets.js';

/** The hint profile of every tool, from the tool table. */
const PROFILES: Readonly<Record<string, HintProfile>> = {
  doctor: 'read',
  send_text: 'send',
  send_template: 'send',
  send_image: 'send',
  send_video: 'send',
  send_document: 'send',
  send_audio: 'send',
  send_sticker: 'send',
  send_reply_buttons: 'send',
  send_list: 'send',
  send_cta_url: 'send',
  send_reaction: 'send',
  send_location: 'send',
  send_contacts: 'send',
  mark_read: 'write-idempotent',
  upload_media: 'write',
  get_media: 'read',
  download_media: 'write-idempotent',
  delete_media: 'destroy',
  list_templates: 'read',
  get_template: 'read',
  create_template: 'write',
  edit_template: 'destroy',
  delete_template: 'destroy',
  get_phone_number: 'read',
  get_business_profile: 'read',
  simulate_event: 'local',
  simulate_build: 'read-local',
  simulate_replay: 'local',
  simulate_loop: 'local-idempotent',
};

const SENDS = TOOL_NAMES.filter((name) => name.startsWith('send_'));

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

describe('hint profiles', () => {
  it('set all four hints of each profile', () => {
    expect(HINTS).toEqual({
      read: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      'read-local': {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      send: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      write: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      'write-idempotent': {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      destroy: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      local: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      'local-idempotent': {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    });
  });
});

describe('definitions', () => {
  const base = {
    name: 'get_media',
    toolset: 'media',
    title: 'T',
    description: 'D',
    input: z.object({}),
    output: z.object({}),
    hints: 'read',
    sends: false,
    run: async () => ({ structured: {}, summary: 'ok' }),
  } as const;

  it('accept a tool that matches the tool table', () => {
    expect(defineTool(base)).toMatchObject({ name: 'get_media', toolset: 'media' });
    expect(Object.isFrozen(defineTool(base))).toBe(true);
  });

  it('refuse a tool that contradicts the tool table', () => {
    expect(() => defineTool({ ...base, name: 'nope' as 'get_media' })).toThrow('TOOL_NAMES');
    expect(() => defineTool({ ...base, toolset: 'messages' })).toThrow('belongs to media');
    expect(() => defineTool({ ...base, name: 'doctor', toolset: 'media' })).toThrow(
      'belongs to always',
    );
    expect(() => defineTool({ ...base, hints: 'loud' as HintProfile })).toThrow('hint profile');
    expect(() =>
      defineTool({ ...base, name: 'send_text', toolset: 'messages', hints: 'send', sends: true }),
    ).toThrow('to or recipient field');
    expect(() =>
      defineTool({
        ...base,
        name: 'send_text',
        toolset: 'messages',
        input: z.object({ to: z.string() }),
        sends: true,
      }),
    ).toThrow('send profile');
  });

  it('refuse a resource or prompt that is not in the name lists', () => {
    const resource = {
      uri: 'myna://limits',
      name: 'limits',
      title: 'T',
      description: 'D',
      listed: () => true,
      read: async () => ({}),
    } as const;
    expect(defineResource(resource).uri).toBe('myna://limits');
    expect(() => defineResource({ ...resource, uri: 'myna://nope' as 'myna://limits' })).toThrow(
      'RESOURCE_URIS',
    );
    const prompt = {
      name: 'draft_template',
      title: 'T',
      description: 'D',
      args: z.object({}),
      get: () => ({ messages: [] }),
    } as const;
    expect(definePrompt(prompt).name).toBe('draft_template');
    expect(() => definePrompt({ ...prompt, name: 'nope' as 'draft_template' })).toThrow(
      'PROMPT_NAMES',
    );
  });

  it('cover every name of the surface in the package catalog', () => {
    expect(DEFAULT_CATALOG.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    expect(DEFAULT_CATALOG.resources.map((resource) => resource.uri)).toEqual([...RESOURCE_URIS]);
    expect(DEFAULT_CATALOG.prompts.map((prompt) => prompt.name)).toEqual([...PROMPT_NAMES]);
    for (const tool of DEFAULT_CATALOG.tools) {
      expect(tool.hints, tool.name).toBe(PROFILES[tool.name]);
      expect(tool.sends, tool.name).toBe(tool.name.startsWith('send_'));
    }
  });
});

describe('the listed surface', () => {
  it('lists every tool in order, each with a title, schemas and the four hints of its profile', async () => {
    harness = await startHarness();
    const { tools } = await harness.client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toBeTruthy();
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.outputSchema?.type, tool.name).toBe('object');
      expect(tool.outputSchema?.properties, tool.name).toHaveProperty('mode');
      expect(tool.annotations, tool.name).toEqual(HINTS[PROFILES[tool.name] as HintProfile]);
    }
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const name of ['doctor', 'get_phone_number', 'get_business_profile']) {
      expect(byName.get(name)?.inputSchema.additionalProperties, name).toBe(false);
    }
    for (const name of SENDS) {
      const schema = byName.get(name)?.inputSchema;
      expect(schema?.properties, name).toHaveProperty('to');
      expect(schema?.properties, name).toHaveProperty('recipient');
      // The JSON Schema cannot say "exactly one of"; the input schema's refinement does.
      expect(schema?.required ?? [], name).not.toContain('to');
      expect(schema?.required ?? [], name).not.toContain('recipient');
    }
  });

  it('lists the resources as JSON and the prompts with their arguments', async () => {
    harness = await startHarness();
    const { resources } = await harness.client.listResources();
    expect(resources.map((resource) => [resource.uri, resource.mimeType])).toEqual(
      RESOURCE_URIS.map((uri) => [uri, 'application/json']),
    );
    const { prompts } = await harness.client.listPrompts();
    expect(
      prompts.map((prompt) => [
        prompt.name,
        prompt.arguments?.map((arg) => [arg.name, arg.required]),
      ]),
    ).toEqual([
      [
        'draft_template',
        [
          ['purpose', true],
          ['category', false],
          ['language', false],
          ['parameterFormat', false],
          ['buttons', false],
        ],
      ],
      [
        'diagnose_failed_send',
        [
          ['code', true],
          ['subcode', false],
          ['details', false],
          ['tool', false],
        ],
      ],
    ]);
  });

  it('serves doctor and one toolset when only that toolset is on', async () => {
    harness = await startHarness({ server: { dryRun: true, toolsets: ['messages'] } });
    const { tools } = await harness.client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['doctor', ...TOOLSETS.messages]);
    expect(enabledTools(harness.runtime.ctx)).toHaveLength(15);
    expect(harness.myna.info.tools).toEqual(['doctor', ...TOOLSETS.messages]);
  });

  it('refuses an unknown toolset', async () => {
    await expect(
      createMynaMcpServer({ dryRun: true, toolsets: ['messages', 'nope' as 'media'] }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('leaves myna://templates out without a business account id', async () => {
    harness = await startHarness({ live: true, server: { businessAccountId: undefined } });
    const { resources } = await harness.client.listResources();
    expect(resources.map((resource) => resource.uri)).not.toContain('myna://templates');
    expect(enabledResources(harness.runtime.ctx)).toHaveLength(4);
  });

  it('registers in name order whatever order the catalog has', async () => {
    const catalog: Catalog = {
      ...DEFAULT_CATALOG,
      tools: [...DEFAULT_CATALOG.tools].reverse(),
      resources: [...DEFAULT_CATALOG.resources].reverse(),
      prompts: [...DEFAULT_CATALOG.prompts].reverse(),
    };
    harness = await startHarness({ catalog });
    expect((await harness.client.listTools()).tools.map((tool) => tool.name)).toEqual([
      ...TOOL_NAMES,
    ]);
    expect((await harness.client.listResources()).resources.map((r) => r.uri)).toEqual([
      ...RESOURCE_URIS,
    ]);
    expect((await harness.client.listPrompts()).prompts.map((p) => p.name)).toEqual([
      ...PROMPT_NAMES,
    ]);
  });
});

// Synthetic definitions for the pipeline.

let release: () => void = () => {};
const slowTool = defineTool({
  name: 'get_media',
  toolset: 'media',
  title: 'Slow read',
  description: 'Waits until the test releases it.',
  input: z.object({ leak: z.boolean().optional() }),
  output: z.object({ note: z.string() }),
  hints: 'read',
  sends: false,
  run: async (input) => {
    if (input.leak === true) {
      return { structured: { note: `token ${TOKEN_CANARY}` }, summary: `Leaked ${TOKEN_CANARY}` };
    }
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { structured: { note: 'late' }, summary: 'Done.' };
  },
});

const slowSend = defineTool({
  name: 'send_text',
  toolset: 'messages',
  title: 'Slow send',
  description: 'Never answers.',
  input: z.object({ to: z.string() }),
  output: z.object({ messageId: z.string() }),
  hints: 'send',
  sends: true,
  run: () => new Promise<never>(() => {}),
});

const localTool = defineTool({
  name: 'simulate_build',
  toolset: 'simulator',
  title: 'Local',
  description: 'Fails or succeeds at once.',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  hints: 'read-local',
  sends: false,
  run: async () => ({ structured: { ok: true }, summary: 'ok' }),
});

const failingResource = defineResource({
  uri: 'myna://phone-number',
  name: 'phone-number',
  title: 'Phone number',
  description: 'Fails like Meta does.',
  listed: () => true,
  read: async () => {
    throw MetaApiError.from({ code: 190, message: `Bad token ${TOKEN_CANARY}`, httpStatus: 401 });
  },
});

const refusingResource = defineResource({
  uri: 'myna://templates',
  name: 'templates',
  title: 'Templates',
  description: 'Refuses with a config failure.',
  listed: () => true,
  read: async () => {
    throw new ToolFailure('config', 'Set WHATSAPP_BUSINESS_ACCOUNT_ID.');
  },
});

const brokenResource = defineResource({
  uri: 'myna://errors',
  name: 'errors',
  title: 'Errors',
  description: 'Breaks unexpectedly.',
  listed: () => true,
  read: async () => {
    throw new Error(`stack ${TOKEN_CANARY}`);
  },
});

const goodResource = defineResource({
  uri: 'myna://limits',
  name: 'limits',
  title: 'Limits',
  description: 'Static.',
  listed: () => true,
  read: async () => ({ token: TOKEN_CANARY, ok: true }),
});

const failingPrompt = definePrompt({
  name: 'diagnose_failed_send',
  title: 'Diagnose',
  description: 'Fails.',
  args: z.object({ code: z.string().regex(/^\d+$/) }),
  get: async (args) => {
    if (args.code === '1') throw new Error(`broken ${TOKEN_CANARY}`);
    return {
      messages: [
        { role: 'user', content: { type: 'text', text: `code ${args.code} ${TOKEN_CANARY}` } },
      ],
    };
  },
});

const pipelineCatalog: Catalog = {
  tools: [slowTool, slowSend, localTool] as ReadonlyArray<AnyToolDefinition>,
  resources: [failingResource, refusingResource, brokenResource, goodResource],
  prompts: [failingPrompt],
};

describe('the call pipeline', () => {
  it('refuses a call cancelled before it starts, without running it', async () => {
    const { server, runtime } = await startServer({ dryRun: true, log: () => {} }, pipelineCatalog);
    try {
      const controller = new AbortController();
      controller.abort();
      const result = await callTool(
        runtime.ctx,
        localTool as AnyToolDefinition,
        {},
        controller.signal,
      );
      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content[1] as { text: string }).text).error).toMatchObject({
        kind: 'timeout',
        message: 'The client cancelled the call before it started.',
      });
    } finally {
      await server.close();
    }
  });

  it('answers dry_run_only for a dry-run tool in live mode, without running it', async () => {
    harness = await startHarness({ live: true });
    const outcome = await harness.call('simulate_loop', {});
    expect(outcome.json).toMatchObject({
      error: { kind: 'dry_run_only', retryable: false, tool: 'simulate_loop', mode: 'live' },
    });
    expect(outcome.summary).toContain('MYNA_MCP_DRY_RUN');
    const dry = await startHarness();
    try {
      const inDryRun = await dry.call('simulate_loop', {});
      expect((inDryRun.json as { error: { kind: string } }).error.kind).not.toBe('dry_run_only');
    } finally {
      await dry.close();
    }
  });

  it('refuses calls once the server is closing', async () => {
    const { server, runtime } = await startServer({ dryRun: true, log: () => {} }, pipelineCatalog);
    await server.close();
    const result = await callTool(
      runtime.ctx,
      localTool as AnyToolDefinition,
      {},
      new AbortController().signal,
    );
    expect(JSON.parse((result.content[1] as { text: string }).text).error.kind).toBe('internal');
  });

  it('times a read out, keeps its slot until the work ends, and logs the late result', async () => {
    harness = await startHarness({
      catalog: pipelineCatalog,
      server: { dryRun: true, toolTimeoutMs: 1_000 },
    });
    const outcome = await harness.call('get_media', {});
    expect(outcome.json).toMatchObject({ error: { kind: 'timeout', retryable: true } });
    expect(harness.runtime.ctx.gate.active).toBe(1);
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(harness.runtime.ctx.gate.active).toBe(0);
    expect(harness.logs.matching('a result after the timeout was discarded')).toHaveLength(1);
  }, 10_000);

  it('makes a send that times out after it started delivery_unknown', async () => {
    harness = await startHarness({
      catalog: pipelineCatalog,
      server: { dryRun: true, toolTimeoutMs: 1_000 },
    });
    const outcome = await harness.call('send_text', { to: '15550001111' });
    expect(outcome.json).toMatchObject({
      error: { kind: 'delivery_unknown', deliveryUnknown: true, retryable: false },
    });
    expect(outcome.summary).toContain('Do not resend automatically');
  }, 10_000);

  it('times out a call that waits too long for a slot, as not started', async () => {
    harness = await startHarness({
      catalog: pipelineCatalog,
      server: { dryRun: true, toolTimeoutMs: 1_000, maxConcurrentCalls: 1 },
    });
    const first = harness.call('get_media', {});
    const second = await harness.call('send_text', { to: '15550001111' });
    expect(second.json).toMatchObject({ error: { kind: 'timeout', deliveryUnknown: false } });
    release();
    await first;
  }, 10_000);

  it('runs local tools without taking a slot', async () => {
    harness = await startHarness({
      catalog: pipelineCatalog,
      server: { dryRun: true, toolTimeoutMs: 1_000, maxConcurrentCalls: 1 },
    });
    const held = harness.call('get_media', {});
    const local = await harness.call('simulate_build', {});
    expect(local.isError).toBe(false);
    release();
    await held;
  });

  it('redacts secrets in results and log lines', async () => {
    harness = await startHarness({
      catalog: pipelineCatalog,
      server: { dryRun: true, accessToken: TOKEN_CANARY },
    });
    const outcome = await harness.call('get_media', { leak: true });
    expect(outcome.structured).toEqual({ mode: 'dry_run', note: 'token [redacted]' });
    expect(outcome.summary).toBe('[dry run] Leaked [redacted]');
    expectNoSecrets(outcome.result);
    harness.runtime.ctx.log.info(`line with ${TOKEN_CANARY}`);
    expectNoSecrets(harness.logs.lines);
  });

  it('turns a failed resource read into a JSON-RPC error with Meta’s code, redacted', async () => {
    harness = await startHarness({
      catalog: pipelineCatalog,
      server: { dryRun: true, accessToken: TOKEN_CANARY },
    });
    const failure = await harness
      .readResource('myna://phone-number')
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: -32603 });
    expect(String((failure as Error).message)).toContain('190');
    expect(String((failure as Error).message)).toContain('auth');
    expectNoSecrets(failure);
    await expect(harness.readResource('myna://templates')).rejects.toThrow(
      'Set WHATSAPP_BUSINESS_ACCOUNT_ID.',
    );
    const broken = await harness.readResource('myna://errors').catch((error: unknown) => error);
    expect(String((broken as Error).message)).toContain('internal error; see the server log');
    expectNoSecrets(broken);
    expect(harness.logs.matching('error: resource myna://errors failed:')).toHaveLength(1);
    expect(harness.logs.matching(/info: resource myna:\/\/errors failed \d+ms$/)).toHaveLength(1);
    expectNoSecrets(harness.logs.lines);
  });

  it('serves a resource as one JSON text, redacted, and refuses an unknown one', async () => {
    harness = await startHarness({
      catalog: pipelineCatalog,
      server: { dryRun: true, accessToken: TOKEN_CANARY },
    });
    const read = await harness.readResource('myna://limits');
    expect(read.contents).toEqual([
      {
        uri: 'myna://limits',
        mimeType: 'application/json',
        text: '{"token":"[redacted]","ok":true}',
      },
    ]);
    await expect(harness.readResource('myna://nope')).rejects.toMatchObject({ code: -32602 });
  });

  it('renders a prompt redacted, refuses a bad argument, and hides an unexpected failure', async () => {
    harness = await startHarness({
      catalog: pipelineCatalog,
      server: { dryRun: true, accessToken: TOKEN_CANARY },
    });
    const prompt = await harness.getPrompt('diagnose_failed_send', { code: '131047' });
    expect(prompt.messages[0]?.content).toEqual({ type: 'text', text: 'code 131047 [redacted]' });
    await expect(harness.getPrompt('diagnose_failed_send', { code: '13a' })).rejects.toMatchObject({
      code: -32602,
    });
    const broken = await harness
      .getPrompt('diagnose_failed_send', { code: '1' })
      .catch((e: unknown) => e);
    expect(broken).toMatchObject({ code: -32603 });
    expectNoSecrets(broken);
  });

  it('answers an unknown tool with a JSON-RPC error', async () => {
    harness = await startHarness();
    await expect(harness.call('nope')).rejects.toMatchObject({ code: -32602 });
  });

  it('keeps sends refused locally out of the window and away from the Graph API', async () => {
    harness = await startHarness({
      live: true,
      server: { allowedRecipients: ['15550001111'], maxSendsPerMinute: 1 },
    });
    const refused = await harness.call('send_text', { to: '15550002222', body: 'Hi' });
    expect(refused.json).toMatchObject({
      error: { kind: 'recipient_not_allowed', deliveryUnknown: false, retryable: false },
    });
    expect(refused.summary).toContain('MYNA_MCP_ALLOWED_RECIPIENTS');
    expect(harness.graph.requests).toHaveLength(0);
    expect(harness.runtime.ctx.sendWindow.used).toBe(0);
    expect((await harness.call('send_text', { to: '+15550001111', body: 'Hi' })).isError).toBe(
      false,
    );
  });

  it('builds send results the output schema accepts', () => {
    expect(
      toSendResult(
        {
          id: 'wamid.1',
          waId: undefined,
          userId: undefined,
          messageStatus: 'accepted',
          response: {} as never,
        },
        { to: '1' },
      ),
    ).toEqual({
      accepted: true,
      deliveryUnknown: false,
      messageId: 'wamid.1',
      to: '1',
      messageStatus: 'accepted',
    });
  });
});
