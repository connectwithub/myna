import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as Mcp from '../src/index.js';
import {
  createMynaMcpServer,
  PROMPT_NAMES,
  RESOURCE_URIS,
  TOOL_NAMES,
  TOOLSETS,
} from '../src/index.js';

// The published surface. Adding or removing an export, or changing a name in
// these lists, is a deliberate change: update the lists in the same commit,
// with a changeset.

const RUNTIME_EXPORTS = [
  'MYNA_MCP_DEFAULTS',
  'PROMPT_NAMES',
  'RESOURCE_URIS',
  'TOOLSETS',
  'TOOL_NAMES',
  'createMynaMcpServer',
  'resolveMynaMcpConfig',
];

/**
 * Type-only exports. TypeScript cannot list a module's types at runtime, so
 * these are checked by `pnpm typecheck`: each name below must resolve.
 */
type TypeExports = [
  Mcp.ConfigSource,
  Mcp.DoctorCheck,
  Mcp.DoctorCheckStatus,
  Mcp.DoctorReport,
  Mcp.HttpServerHandle,
  Mcp.MynaMcpMode,
  Mcp.MynaMcpServer,
  Mcp.MynaMcpServerOptions,
  Mcp.MynaServerInfo,
  Mcp.PromptName,
  Mcp.ResolveConfigInput,
  Mcp.ResolvedMynaMcpConfig,
  Mcp.ResourceUri,
  Mcp.SendResult,
  Mcp.ServeHttpOptions,
  Mcp.ToolErrorBody,
  Mcp.ToolErrorKind,
  Mcp.ToolName,
  Mcp.Toolset,
  Mcp.TransportChoice,
];

/** The members of `MynaMcpServer`, the object `createMynaMcpServer` resolves with. */
const SERVER_METHODS = ['close', 'createServer', 'serveHttp', 'serveStdio'] as const;
const SERVER_PROPERTIES = ['graph', 'info', 'server'] as const;
type ServerMember = (typeof SERVER_METHODS)[number] | (typeof SERVER_PROPERTIES)[number];

const EXPECTED_TOOL_NAMES = [
  'doctor',
  'send_text',
  'send_template',
  'send_image',
  'send_video',
  'send_document',
  'send_audio',
  'send_sticker',
  'send_reply_buttons',
  'send_list',
  'send_cta_url',
  'send_reaction',
  'send_location',
  'send_contacts',
  'mark_read',
  'upload_media',
  'get_media',
  'download_media',
  'delete_media',
  'list_templates',
  'get_template',
  'create_template',
  'edit_template',
  'delete_template',
  'get_phone_number',
  'get_business_profile',
  'simulate_event',
  'simulate_build',
  'simulate_replay',
  'simulate_loop',
];

describe('public API', () => {
  it('@mynakit/mcp exports exactly the listed runtime names', async () => {
    const names = Object.keys(await import('../src/index.js')).sort();
    expect(names).toEqual([...RUNTIME_EXPORTS].sort());
  });

  it('keeps the runtime list sorted, so a diff shows what changed', () => {
    expect(RUNTIME_EXPORTS).toEqual([...RUNTIME_EXPORTS].sort());
  });

  it('exports the listed types', () => {
    expectTypeOf<TypeExports>().toBeArray();
    expectTypeOf<TypeExports['length']>().toEqualTypeOf<20>();
  });

  it('pins the members of the server createMynaMcpServer returns', async () => {
    expectTypeOf<keyof Mcp.MynaMcpServer>().toEqualTypeOf<ServerMember>();
    const myna = await createMynaMcpServer({ dryRun: true, log: () => {} });
    try {
      for (const method of SERVER_METHODS) expect(typeof myna[method], method).toBe('function');
      for (const property of SERVER_PROPERTIES) expect(myna[property], property).toBeDefined();
    } finally {
      await myna.close();
    }
  });

  it('pins the tool names and their order', () => {
    expect(TOOL_NAMES).toEqual(EXPECTED_TOOL_NAMES);
    expectTypeOf<Mcp.ToolName>().toEqualTypeOf<(typeof TOOL_NAMES)[number]>();
  });

  it('pins the toolsets, which together hold every tool but doctor once', () => {
    expect(TOOLSETS).toEqual({
      messages: EXPECTED_TOOL_NAMES.slice(1, 15),
      media: ['upload_media', 'get_media', 'download_media', 'delete_media'],
      templates: [
        'list_templates',
        'get_template',
        'create_template',
        'edit_template',
        'delete_template',
      ],
      account: ['get_phone_number', 'get_business_profile'],
      simulator: ['simulate_event', 'simulate_build', 'simulate_replay', 'simulate_loop'],
    });
    expect(Object.values(TOOLSETS).flat()).toEqual(EXPECTED_TOOL_NAMES.slice(1));
  });

  it('pins the resource URIs and the prompt names', () => {
    expect(RESOURCE_URIS).toEqual([
      'myna://phone-number',
      'myna://business-profile',
      'myna://templates',
      'myna://errors',
      'myna://limits',
    ]);
    expect(PROMPT_NAMES).toEqual(['draft_template', 'diagnose_failed_send']);
  });

  it('cannot have its name lists changed at runtime', () => {
    expect(Object.isFrozen(TOOLSETS)).toBe(true);
    expectTypeOf(TOOL_NAMES).toExtend<ReadonlyArray<string>>();
  });
});
