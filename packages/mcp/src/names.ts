/**
 * The public names of the server: tools, toolsets, resources and prompts. They
 * are part of the package's API and keep their order: `tools/list` follows
 * {@link TOOL_NAMES}.
 */

/**
 * Every tool, in the order `tools/list` returns them. `doctor` comes first
 * because it is the first call the server's instructions suggest.
 */
export const TOOL_NAMES = [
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
] as const;

/** The name of one tool, e.g. `send_text`. */
export type ToolName = (typeof TOOL_NAMES)[number];

/**
 * A group of tools that can be switched on or off together with
 * `MYNA_MCP_TOOLSETS` or the `toolsets` option. `doctor` belongs to none: it is
 * always on.
 */
export type Toolset = 'messages' | 'media' | 'templates' | 'account' | 'simulator';

/**
 * The tools of each toolset, in {@link TOOL_NAMES} order. Turning a toolset off
 * removes its tools from `tools/list`; it never changes a tool that stays.
 */
export const TOOLSETS = Object.freeze({
  /** Every send tool and `mark_read`. */
  messages: [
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
  ],
  /** Upload, read, download and delete media. */
  media: ['upload_media', 'get_media', 'download_media', 'delete_media'],
  /** Template management on the business account. */
  templates: [
    'list_templates',
    'get_template',
    'create_template',
    'edit_template',
    'delete_template',
  ],
  /** The phone number and its business profile, read only. */
  account: ['get_phone_number', 'get_business_profile'],
  /** Simulated webhooks for a local endpoint. */
  simulator: ['simulate_event', 'simulate_build', 'simulate_replay', 'simulate_loop'],
} as const satisfies Readonly<Record<Toolset, ReadonlyArray<ToolName>>>);

/** Every resource URI, in the order `resources/list` returns them. */
export const RESOURCE_URIS = [
  'myna://phone-number',
  'myna://business-profile',
  'myna://templates',
  'myna://errors',
  'myna://limits',
] as const;

/** The URI of one resource, e.g. `myna://limits`. */
export type ResourceUri = (typeof RESOURCE_URIS)[number];

/** Every prompt, in the order `prompts/list` returns them. */
export const PROMPT_NAMES = ['draft_template', 'diagnose_failed_send'] as const;

/** The name of one prompt, e.g. `draft_template`. */
export type PromptName = (typeof PROMPT_NAMES)[number];

/** The toolset names, in the order of {@link TOOLSETS}. */
export const TOOLSET_NAMES: ReadonlyArray<Toolset> = Object.freeze(
  Object.keys(TOOLSETS) as Toolset[],
);

/** True when `value` names a toolset. */
export function isToolset(value: string): value is Toolset {
  return Object.hasOwn(TOOLSETS, value);
}

/** The toolset a tool belongs to, or `undefined` for `doctor`, which is always on. */
export function toolsetOf(name: ToolName): Toolset | undefined {
  return TOOLSET_NAMES.find((toolset) =>
    (TOOLSETS[toolset] as ReadonlyArray<ToolName>).includes(name),
  );
}
