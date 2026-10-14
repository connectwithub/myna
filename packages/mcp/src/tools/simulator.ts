import { readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ConversationSchema,
  LIMITS,
  MynaError,
  PricingSchema,
  ReferralSchema,
  type WebhookPayload,
} from '@mynakit/cloud-api';
import type { AcceptedMessage, FakeGraphApi } from '@mynakit/cloud-api/testing';
import { WEBHOOK_EVENT_NAMES, type WebhookEventName } from '@mynakit/webhooks';
import {
  type BuildInput,
  type DeliveryResult,
  loadRecordedWebhooks,
  type RecordedWebhook,
  type StatusLoop,
  type StatusPlan,
  type WebhookSimulator,
} from '@mynakit/webhooks/simulator';
import * as z from 'zod';
import type { MynaContext, ToolContext } from '../context.js';
import { MYNA_MCP_DEFAULTS } from '../defaults.js';
import { defineTool } from '../registry.js';
import { ToolFailure } from '../results.js';
import { isLoopbackUrl } from '../safety/loopback.js';
import { relativeToRoot, resolveExistingPath } from '../safety/paths.js';

// Every simulate_* tool reaches loopback only: the target URL is checked before
// anything is built, and the simulator itself refuses any other host as well.

const DIGITS = /^\d+$/;

const digits = () => z.string().regex(DIGITS, 'expected digits only');

const TimeSchema = z.union([
  z.number().int().nonnegative(),
  z.string().regex(DIGITS, 'expected Unix seconds'),
]);

/** A JSON object in Meta's wire format, unknown fields kept. */
const WireObjectSchema = z.looseObject({});

/**
 * The fields the event builders take, flattened into one object: each field
 * says which events take it, and {@link checkBuildInput} refuses a field the
 * chosen event does not take. Every field is optional and overrides a default.
 */
export const SimulatedEventInputSchema = z.strictObject({
  id: z.string().min(1).optional().describe('message.*: the message id. Default: a new wamid. id.'),
  from: digits()
    .nullable()
    .optional()
    .describe(
      'message.*: the sender, digits only without +, or null for a sender Meta names only by user id. Default: the first phone number on the allow list, or a sample number.',
    ),
  fromUserId: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'message.*: the sender’s business-scoped user id (from_user_id and the contact’s user_id), or null for none, the phone-number-only shape. Default: a sample id derived from the sender’s number.',
    ),
  parentUserId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'message.*, status.* and user.preference: the user’s parent business-scoped user id (from_parent_user_id, recipient_parent_user_id or parent_user_id, and the contact’s parent_user_id). Default: none.',
    ),
  profileName: z.string().optional().describe('message.*: the sender’s profile name.'),
  timestamp: TimeSchema.optional().describe(
    'message.*, status.* and user.preference: when it happened, in Unix seconds. Default: now.',
  ),
  replyTo: z
    .string()
    .min(1)
    .optional()
    .describe(
      'message.*: id of the message this one replies to (context.id), e.g. a messageId a send tool returned.',
    ),
  referral: z
    .union([z.literal(true), ReferralSchema.partial()])
    .optional()
    .describe(
      'message.*: a Click to WhatsApp ad referral: true for a sample one, or its fields in Meta’s wire format.',
    ),
  forwarded: z.boolean().optional().describe('message.*: mark the message as forwarded.'),
  mediaId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'message.image, video, audio, document and sticker: the media id. Default: a sample id.',
    ),
  mimeType: z
    .string()
    .min(1)
    .optional()
    .describe(
      'message.image, video, audio, document and sticker: the file’s MIME type. Default: one Meta accepts for the kind.',
    ),
  body: z.string().optional().describe('message.text: the text. Default: a sample text.'),
  caption: z.string().optional().describe('message.image, video and document: the caption.'),
  voice: z.boolean().optional().describe('message.audio: true for a voice note.'),
  filename: z.string().optional().describe('message.document: the file name.'),
  animated: z.boolean().optional().describe('message.sticker: true for an animated sticker.'),
  targetMessageId: z
    .string()
    .min(1)
    .optional()
    .describe('message.reaction: id of the message reacted to.'),
  emoji: z
    .string()
    .nullable()
    .optional()
    .describe('message.reaction: the emoji, or null for a removed reaction.'),
  latitude: z.number().optional().describe('message.location: latitude in degrees, -90 to 90.'),
  longitude: z.number().optional().describe('message.location: longitude in degrees, -180 to 180.'),
  name: z.string().optional().describe('message.location: the place’s name.'),
  address: z.string().optional().describe('message.location: the place’s address.'),
  contacts: z
    .array(WireObjectSchema)
    .optional()
    .describe('message.contacts: the contact cards, in Meta’s wire format.'),
  payload: z
    .string()
    .optional()
    .describe('message.button: the payload of the tapped quick-reply button.'),
  text: z.string().optional().describe('message.button: the label of the tapped button.'),
  buttonId: z
    .string()
    .optional()
    .describe('message.button_reply: the id of the tapped reply button.'),
  title: z
    .string()
    .optional()
    .describe(
      'message.button_reply and list_reply: the button or row title. message.unsupported, status.failed and platform.error: the error’s title.',
    ),
  rowId: z.string().optional().describe('message.list_reply: the id of the chosen row.'),
  description: z.string().optional().describe('message.list_reply: the row’s description.'),
  flowToken: z.string().optional().describe('message.flow_reply: the flow token.'),
  response: WireObjectSchema.optional().describe(
    'message.flow_reply: the answers, written into response_json next to flow_token.',
  ),
  order: WireObjectSchema.optional().describe(
    'message.order: the order object, in Meta’s wire format.',
  ),
  systemType: z
    .enum(['user_changed_number', 'user_changed_user_id'])
    .optional()
    .describe(
      'message.system: user_changed_number (the default), a move to a new phone number, or user_changed_user_id, a new business-scoped user id without the new number. Both carry the new user_id and the previous_user_id.',
    ),
  system: WireObjectSchema.optional().describe(
    'message.system: the system object, in Meta’s wire format, sent as given instead of systemType’s.',
  ),
  originalMessageId: z
    .string()
    .min(1)
    .optional()
    .describe('message.edit and message.revoke: id of the edited or deleted message.'),
  message: z
    .union([z.string(), WireObjectSchema])
    .optional()
    .describe(
      'message.edit: the edited message, an object in Meta’s wire format. message.unsupported, status.failed and platform.error: the error’s message, a string.',
    ),
  code: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'message.unsupported, status.failed and platform.error: Meta’s error code, e.g. 131026. Default: a code that fits the event.',
    ),
  details: z
    .string()
    .optional()
    .describe('message.unsupported, status.failed and platform.error: error_data.details.'),
  unsupportedType: z.string().optional().describe('message.unsupported: the type the user sent.'),
  type: z.string().optional().describe('message.unknown: the message type.'),
  fields: WireObjectSchema.optional().describe('message.unknown: fields to add to the message.'),
  messageId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'status.*: id of the outbound message, e.g. a messageId a send tool returned. Default: a new wamid. id.',
    ),
  recipientId: digits()
    .nullable()
    .optional()
    .describe(
      'status.*: the recipient, digits only without +, or null for a recipient Meta names only by user id. Default: the first phone number on the allow list, or a sample number.',
    ),
  recipientUserId: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'status.*: the recipient’s business-scoped user id (recipient_user_id and the contact’s user_id), or null for none, the phone-number-only shape. Default: a sample id derived from the recipient’s number, except on a failed status of a message sent to a number.',
    ),
  callbackData: z
    .string()
    .max(LIMITS.callbackData)
    .optional()
    .describe(
      `status.*: biz_opaque_callback_data, as the send set it, at most ${LIMITS.callbackData} characters.`,
    ),
  pricing: PricingSchema.nullable()
    .optional()
    .describe(
      'status.*: the pricing object in Meta’s wire format, or null for none. Default: service pricing on sent and delivered.',
    ),
  conversation: ConversationSchema.optional().describe(
    'status.*: a conversation object in Meta’s wire format. Absent by default, as on current Graph versions.',
  ),
  status: z
    .string()
    .optional()
    .describe(
      'status.unknown: the status value. phone_number.username: approved (the default), reserved or deleted.',
    ),
  time: TimeSchema.optional().describe(
    'template.*, account.update, phone_number.* and change.unknown: entry.time, in Unix seconds. Default: now.',
  ),
  templateId: z
    .union([z.string().min(1), z.number().int().nonnegative()])
    .optional()
    .describe('template.*: the template id. Default: the first dry-run template’s id.'),
  templateName: z.string().optional().describe('template.*: the template’s name.'),
  language: z.string().optional().describe('template.*: the template’s language code, e.g. en_US.'),
  event: z
    .string()
    .optional()
    .describe(
      'template.status: the new status, e.g. APPROVED or REJECTED. account.update and phone_number.quality: what happened.',
    ),
  reason: z.string().optional().describe('template.status: Meta’s reason.'),
  previousScore: z.string().optional().describe('template.quality: the score before, e.g. GREEN.'),
  newScore: z.string().optional().describe('template.quality: the new score, e.g. YELLOW.'),
  newCategory: z
    .string()
    .optional()
    .describe('template.category: the category now, or after the change.'),
  previousCategory: z
    .string()
    .optional()
    .describe('template.category: the category before a completed change.'),
  correctCategory: z
    .string()
    .optional()
    .describe('template.category: the category Meta will move the template to.'),
  effectiveAt: TimeSchema.optional().describe(
    'template.category: when Meta will make the change, in Unix seconds.',
  ),
  dailyConversationLimit: z
    .string()
    .optional()
    .describe('phone_number.quality: the daily messaging limit, e.g. TIER_10K.'),
  decision: z
    .string()
    .optional()
    .describe('phone_number.name: the decision, e.g. APPROVED or REJECTED.'),
  requestedName: z.string().optional().describe('phone_number.name: the requested display name.'),
  rejectionReason: z.string().optional().describe('phone_number.name: why a name was rejected.'),
  username: z
    .string()
    .min(1)
    .optional()
    .describe(
      'message.* but message.system, status.delivered, status.read and user.preference: the user’s username (the contact’s profile.username). phone_number.username: the business’s username; left out when status is deleted.',
    ),
  context: z
    .string()
    .optional()
    .describe('phone_number.username: why, e.g. revoked when Meta revoked the username.'),
  field: z.string().optional().describe('change.unknown: the webhook field.'),
  value: WireObjectSchema.optional().describe(
    'change.unknown: the change’s value, in Meta’s wire format.',
  ),
  waId: digits()
    .nullable()
    .optional()
    .describe(
      'user.preference: the user, digits only without +, or null for a user Meta names only by user id.',
    ),
  userId: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'user.preference: the user’s business-scoped user id, or null for none, the phone-number-only shape. Default: a sample id derived from the user’s number.',
    ),
  category: z
    .string()
    .optional()
    .describe('user.preference: what the preference is about. Default marketing_messages.'),
  preference: z.string().optional().describe('user.preference: stop (the default) or resume.'),
});

/** The tool input of the event builders, as {@link SimulatedEventInputSchema} parses it. */
export type SimulatedEventInput = z.output<typeof SimulatedEventInputSchema>;

const MESSAGE = [
  'id',
  'from',
  'fromUserId',
  'parentUserId',
  'profileName',
  'timestamp',
  'replyTo',
  'referral',
  'forwarded',
] as const;
/** The fields of a message that lists its sender in contacts: all but message.system. */
const LISTED = [...MESSAGE, 'username'] as const;
const MEDIA = [...LISTED, 'mediaId', 'mimeType'] as const;
const ERROR = ['code', 'title', 'message', 'details'] as const;
const STATUS = [
  'messageId',
  'recipientId',
  'recipientUserId',
  'parentUserId',
  'callbackData',
  'pricing',
  'conversation',
  'timestamp',
] as const;
const TEMPLATE = ['time', 'templateId', 'templateName', 'language'] as const;

/**
 * The input fields each event's builder takes, from the simulator's
 * `BuildInput`. A field of {@link SimulatedEventInputSchema} that is not listed
 * for the chosen event is refused.
 */
export const BUILD_INPUT_FIELDS = {
  'message.text': [...LISTED, 'body'],
  'message.image': [...MEDIA, 'caption'],
  'message.video': [...MEDIA, 'caption'],
  'message.audio': [...MEDIA, 'voice'],
  'message.document': [...MEDIA, 'caption', 'filename'],
  'message.sticker': [...MEDIA, 'animated'],
  'message.reaction': [...LISTED, 'targetMessageId', 'emoji'],
  'message.location': [...LISTED, 'latitude', 'longitude', 'name', 'address'],
  'message.contacts': [...LISTED, 'contacts'],
  'message.button': [...LISTED, 'payload', 'text'],
  'message.button_reply': [...LISTED, 'buttonId', 'title'],
  'message.list_reply': [...LISTED, 'rowId', 'title', 'description'],
  'message.flow_reply': [...LISTED, 'flowToken', 'response'],
  'message.order': [...LISTED, 'order'],
  'message.system': [...MESSAGE, 'systemType', 'system'],
  'message.edit': [...LISTED, 'originalMessageId', 'message'],
  'message.revoke': [...LISTED, 'originalMessageId'],
  'message.unsupported': [...LISTED, ...ERROR, 'unsupportedType'],
  'message.unknown': [...LISTED, 'type', 'fields'],
  'status.sent': STATUS,
  'status.delivered': [...STATUS, 'username'],
  'status.read': [...STATUS, 'username'],
  'status.played': STATUS,
  'status.failed': [...STATUS, ...ERROR],
  'status.deleted': STATUS,
  'status.unknown': [...STATUS, 'status'],
  'platform.error': ERROR,
  'template.status': [...TEMPLATE, 'event', 'reason'],
  'template.quality': [...TEMPLATE, 'previousScore', 'newScore'],
  'template.category': [
    ...TEMPLATE,
    'newCategory',
    'previousCategory',
    'correctCategory',
    'effectiveAt',
  ],
  'account.update': ['time', 'event'],
  'phone_number.quality': ['time', 'event', 'dailyConversationLimit'],
  'phone_number.name': ['time', 'decision', 'requestedName', 'rejectionReason'],
  'phone_number.username': ['time', 'username', 'status', 'context'],
  'change.unknown': ['time', 'field', 'value'],
  'user.preference': [
    'waId',
    'userId',
    'parentUserId',
    'username',
    'category',
    'preference',
    'timestamp',
  ],
} as const satisfies {
  readonly [N in WebhookEventName]: ReadonlyArray<keyof BuildInput[N] & keyof SimulatedEventInput>;
};

/**
 * Check that `input` holds only fields `event` takes, and that `message` has
 * the type the event wants, then hand it to the builder unchanged.
 *
 * @throws {ToolFailure} `validation`, with a path per field at fault.
 */
export function checkBuildInput<N extends WebhookEventName>(
  event: N,
  input: SimulatedEventInput | undefined,
): BuildInput[N] {
  const allowed: ReadonlyArray<string> = BUILD_INPUT_FIELDS[event];
  const issues: Array<{ path: Array<string | number>; message: string }> = [];
  for (const [key, value] of Object.entries(input ?? {})) {
    if (value === undefined) continue;
    if (!allowed.includes(key)) {
      issues.push({ path: ['input', key], message: `${event} takes ${allowed.join(', ')}` });
    } else if (key === 'message' && (typeof value === 'object') !== (event === 'message.edit')) {
      issues.push({
        path: ['input', key],
        message:
          event === 'message.edit'
            ? 'expected the edited message, an object'
            : 'expected the error’s message, a string',
      });
    }
  }
  if (issues.length > 0) {
    throw new ToolFailure('validation', `The input does not fit ${event}.`, { issues });
  }
  return (input ?? {}) as BuildInput[N];
}

const EventNameSchema = z
  .enum(WEBHOOK_EVENT_NAMES)
  .describe(
    'The webhook event, e.g. message.text (an inbound text), status.read or template.status. Each has realistic defaults.',
  );

const UrlSchema = z
  .string()
  .min(1)
  .describe(
    'Where to POST: an http or https URL on this machine (localhost, 127.0.0.0/8 or [::1]). Default: MYNA_MCP_WEBHOOK_URL.',
  );

const WebhookPayloadOutputSchema = z
  .looseObject({
    object: z.string().describe('whatsapp_business_account.'),
    entry: z.array(WireObjectSchema).describe('The entries, in Meta’s wire format.'),
  })
  .describe('The webhook body, as Meta would send it.');

const InputFieldSchema = SimulatedEventInputSchema.optional().describe(
  'Fields that override the event’s defaults. Each field says which events take it; any other field is refused.',
);

/** The target of a delivery: `url`, or the configured webhook URL, checked to be loopback. */
export function targetUrl(ctx: Pick<MynaContext, 'settings'>, url: string | undefined): string {
  const target = url ?? ctx.settings.webhookUrl;
  if (target === undefined) {
    throw new ToolFailure('config', 'There is no webhook URL to deliver to.', {
      hint: 'Pass url, or set MYNA_MCP_WEBHOOK_URL to your local endpoint and restart the server.',
    });
  }
  if (!isLoopbackUrl(target)) {
    throw new ToolFailure(
      'url_not_loopback',
      'The url is not an http or https URL on this machine; simulated webhooks go only to localhost, 127.0.0.0/8 or [::1].',
      { hint: 'Point url at your local endpoint, e.g. http://127.0.0.1:3000/webhook.' },
    );
  }
  return target;
}

function build<N extends WebhookEventName>(
  simulator: WebhookSimulator,
  event: N,
  input: SimulatedEventInput | undefined,
): WebhookPayload {
  const fields = checkBuildInput(event, input);
  try {
    return simulator.build(event, fields);
  } catch (error) {
    if (error instanceof MynaError) {
      throw new ToolFailure('validation', `Cannot build ${event}: ${error.message}`, {
        cause: error,
      });
    }
    throw error;
  }
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

function hostOf(url: string): string {
  return new URL(url).host;
}

function rejectionHint(status: number): string {
  if (status === 401 || status === 403) {
    return 'The endpoint verifies signatures with a different app secret: set MYNA_APP_SECRET to the secret it verifies with, and restart the server.';
  }
  if (status === 404 || status === 405) {
    return 'The endpoint takes no webhooks at this path: check the path of the url.';
  }
  return 'Check the endpoint’s own log for why it refused the webhook.';
}

function rejected(status: number, message: string): ToolFailure {
  return new ToolFailure('endpoint_rejected', message, {
    httpStatus: status,
    hint: rejectionHint(status),
  });
}

function unreachable(url: string, message: string, error: unknown): ToolFailure {
  return new ToolFailure('network', `Nothing answered at ${hostOf(url)}. ${message}`, {
    hint: 'Start your local endpoint, or check url and MYNA_MCP_WEBHOOK_URL.',
    cause: error,
  });
}

/** The id of the first message or status in a payload, when it holds one. */
export function itemIdOf(payload: WebhookPayload): string | undefined {
  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      const value: unknown = change.value;
      if (typeof value !== 'object' || value === null) continue;
      for (const key of ['messages', 'statuses'] as const) {
        const items = (value as Record<string, unknown>)[key];
        const first: unknown = Array.isArray(items) ? items[0] : undefined;
        const id =
          typeof first === 'object' && first !== null
            ? (first as Record<string, unknown>).id
            : undefined;
        if (typeof id === 'string') return id;
      }
    }
  }
  return undefined;
}

/** `simulate_event`: build one webhook event and deliver it, signed, to the local endpoint. */
export const simulateEventTool = defineTool({
  name: 'simulate_event',
  toolset: 'simulator',
  title: 'Deliver a simulated webhook',
  description:
    'Build one webhook event with realistic defaults, sign it with MYNA_APP_SECRET and POST it to your local webhook endpoint (loopback only), to test how the endpoint handles an inbound message, a status or an account update. input overrides the defaults. Returns the HTTP status and the message id; the payload too with includePayload.',
  input: z.object({
    event: EventNameSchema,
    input: InputFieldSchema,
    url: UrlSchema.optional(),
    includePayload: z
      .boolean()
      .optional()
      .describe('Return the delivered payload as well. Default false.'),
  }),
  output: z.object({
    event: EventNameSchema,
    url: z.string().describe('Where the webhook was delivered.'),
    status: z.number().int().describe('The HTTP status the endpoint answered with.'),
    messageId: z
      .string()
      .optional()
      .describe('The id of the message or status in the webhook, when it has one.'),
    payload: WebhookPayloadOutputSchema.optional(),
  }),
  hints: 'local',
  sends: false,
  run: async (input, ctx) => {
    const url = targetUrl(ctx, input.url);
    const simulator = ctx.signingSimulator();
    const payload = build(simulator, input.event, input.input);
    let result: DeliveryResult;
    try {
      result = await simulator.deliver(url, payload);
    } catch (error) {
      throw unreachable(url, 'The webhook was not delivered.', error);
    }
    if (!isSuccess(result.status)) {
      throw rejected(
        result.status,
        `The endpoint answered ${input.event} with HTTP ${result.status}.`,
      );
    }
    const messageId = itemIdOf(payload);
    return {
      structured: {
        event: input.event,
        url,
        status: result.status,
        ...(messageId === undefined ? {} : { messageId }),
        ...(input.includePayload === true ? { payload } : {}),
      },
      summary: `Delivered ${input.event} to the endpoint: HTTP ${result.status}${messageId === undefined ? '' : `, id ${messageId}`}.`,
    };
  },
});

/** `simulate_build`: build one webhook payload without delivering it. */
export const simulateBuildTool = defineTool({
  name: 'simulate_build',
  toolset: 'simulator',
  title: 'Build a webhook payload',
  description:
    'Build the payload of one webhook event, as Meta would send it, without signing or delivering it. Works without an app secret; use it to see the shape of an event before handling it. input overrides the defaults.',
  input: z.object({ event: EventNameSchema, input: InputFieldSchema }),
  output: z.object({ event: EventNameSchema, payload: WebhookPayloadOutputSchema }),
  hints: 'read-local',
  sends: false,
  run: async (input, ctx) => {
    const payload = build(ctx.simulator, input.event, input.input);
    const id = itemIdOf(payload);
    return {
      structured: { event: input.event, payload },
      summary: `Built a ${input.event} payload${id === undefined ? '' : ` with id ${id}`}; nothing was delivered.`,
    };
  },
});

/** A recorded webhook and the file it came from, relative to the root. */
interface RootedRecording {
  readonly file: string;
  readonly recording: RecordedWebhook;
}

/** Leave this much of the tool timeout for the result, so a long replay stops itself first. */
const REPLAY_TIMEOUT_MARGIN_MS = 500;

/**
 * The `.json` files to replay: the file itself, or every `.json` file below a
 * directory in path order. Symbolic links inside a directory are skipped.
 */
async function recordingFiles(absolute: string): Promise<string[]> {
  if (!(await stat(absolute)).isDirectory()) return [absolute];
  const entries = await readdir(absolute, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((file) => ({ file, key: relative(absolute, file).split(sep).join('/') }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ file }) => file);
}

async function loadRecordings(ctx: ToolContext, path: string): Promise<RootedRecording[]> {
  const resolved = await resolveExistingPath(ctx.root, path);
  const files = await recordingFiles(resolved.absolute);
  const shown = resolved.relative === '' ? '.' : resolved.relative;
  const max = MYNA_MCP_DEFAULTS.replayMaxFiles;
  if (files.length === 0) throw new ToolFailure('file', `${shown} holds no .json files.`);
  if (files.length > max) {
    throw new ToolFailure(
      'file',
      `${shown} holds ${files.length} .json files; one call replays at most ${max}.`,
      { hint: 'Replay a smaller directory, or one file at a time.' },
    );
  }
  const recordings: RootedRecording[] = [];
  for (const file of files) {
    const name = relativeToRoot(ctx.root, file);
    try {
      const [recording] = await loadRecordedWebhooks(file);
      if (recording === undefined) throw new Error(`${file} holds no recording`);
      recordings.push({ file: name, recording });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ToolFailure('file', `${reason.split(file).join(name)}. Nothing was delivered.`, {
        hint: 'A recorded webhook file is { "meta": { "recordedOn": "YYYY-MM-DD", "receivedAt"?: ISO time }, "body": the webhook payload }.',
        cause: error,
      });
    }
  }
  return recordings;
}

/** The wait before each recording: the recorded gaps divided by `speed`, each capped. */
export function replayWaits(
  recordings: ReadonlyArray<RecordedWebhook>,
  timing: 'none' | 'recorded',
  speed: number,
  maxDelayMs: number,
): number[] {
  const receivedAt = (recording: RecordedWebhook | undefined) => {
    const ms =
      recording?.meta.receivedAt === undefined ? Number.NaN : Date.parse(recording.meta.receivedAt);
    return Number.isNaN(ms) ? undefined : ms;
  };
  return recordings.map((recording, index) => {
    if (timing === 'none' || index === 0) return 0;
    const previous = receivedAt(recordings[index - 1]);
    const current = receivedAt(recording);
    if (previous === undefined || current === undefined) return 0;
    return Math.min(Math.max(current - previous, 0) / speed, maxDelayMs);
  });
}

/** `simulate_replay`: re-sign and deliver recorded webhooks from files under the root. */
export const simulateReplayTool = defineTool({
  name: 'simulate_replay',
  toolset: 'simulator',
  title: 'Replay recorded webhooks',
  description: `Re-sign recorded webhooks with MYNA_APP_SECRET and deliver them to your local endpoint (loopback only): one .json file, or every .json file below a directory in file-name order, at most ${MYNA_MCP_DEFAULTS.replayMaxFiles}. Each file is { meta: { recordedOn, receivedAt? }, body }. Every file is checked before the first delivery, and the replay stops at the first refusal.`,
  input: z.object({
    path: z
      .string()
      .min(1)
      .describe(
        'A .json file or a directory, relative to the server root (MYNA_MCP_ROOT) or absolute inside it.',
      ),
    url: UrlSchema.optional(),
    timing: z
      .enum(['none', 'recorded'])
      .optional()
      .describe(
        'none (the default) delivers back to back; recorded keeps the gaps between the receivedAt times.',
      ),
    speed: z
      .number()
      .positive()
      .optional()
      .describe('With timing recorded: divide the recorded gaps by this. Default 1.'),
    maxDelayMs: z
      .number()
      .int()
      .nonnegative()
      .max(MYNA_MCP_DEFAULTS.replayMaxDelayMs)
      .optional()
      .describe(
        `With timing recorded: the longest wait between two deliveries, in milliseconds, at most ${MYNA_MCP_DEFAULTS.replayMaxDelayMs}. Default ${MYNA_MCP_DEFAULTS.replayMaxDelayMs}.`,
      ),
  }),
  output: z.object({
    url: z.string().describe('Where the webhooks were delivered.'),
    delivered: z.number().int().describe('How many webhooks were delivered.'),
    results: z
      .array(
        z.object({
          file: z.string().describe('The file, relative to the server root.'),
          status: z.number().int().describe('The HTTP status the endpoint answered with.'),
        }),
      )
      .describe('One entry per file, in delivery order.'),
  }),
  hints: 'local',
  sends: false,
  run: async (input, ctx) => {
    const url = targetUrl(ctx, input.url);
    const simulator = ctx.signingSimulator();
    const recordings = await loadRecordings(ctx, input.path);
    const waits = replayWaits(
      recordings.map(({ recording }) => recording),
      input.timing ?? 'none',
      input.speed ?? 1,
      input.maxDelayMs ?? MYNA_MCP_DEFAULTS.replayMaxDelayMs,
    );
    const budget = Math.max(ctx.settings.toolTimeoutMs - REPLAY_TIMEOUT_MARGIN_MS, 0);
    const startedAt = Date.now();
    const results: Array<{ file: string; status: number }> = [];
    const progress = () =>
      `${results.length} of ${recordings.length} ${recordings.length === 1 ? 'file was' : 'files were'} delivered before.`;

    for (const [index, { file, recording }] of recordings.entries()) {
      const wait = waits[index] ?? 0;
      if (Date.now() - startedAt + wait > budget) {
        throw new ToolFailure(
          'timeout',
          `The replay would not finish within ${ctx.settings.toolTimeoutMs} ms, so it stopped: ${progress()}`,
          { hint: 'Use timing none, a higher speed or a lower maxDelayMs, or replay fewer files.' },
        );
      }
      try {
        if (wait > 0) await sleep(wait, undefined, { signal: ctx.signal });
        ctx.signal.throwIfAborted();
      } catch (error) {
        throw new ToolFailure('timeout', `The client cancelled the replay: ${progress()}`, {
          cause: error,
        });
      }
      let result: DeliveryResult | undefined;
      try {
        [result] = await simulator.replay(url, [recording]);
      } catch (error) {
        throw unreachable(url, `${file} was not delivered; ${progress()}`, error);
      }
      const status = result?.status ?? 0;
      if (!isSuccess(status)) {
        throw rejected(
          status,
          `The endpoint answered ${file} with HTTP ${status}, so the replay stopped: ${progress()}`,
        );
      }
      results.push({ file, status });
    }
    return {
      structured: { url, delivered: results.length, results },
      summary: `Replayed ${results.length} recorded ${results.length === 1 ? 'webhook' : 'webhooks'} to the endpoint, each answered with 2xx.`,
    };
  },
});

/** A failure `simulate_loop` puts on the next send that matches it. */
interface QueuedFailure {
  /** The recipient, when the failure names one: a phone number's digits, or a business-scoped user id whole. */
  readonly to: string | undefined;
  /** The message id, when the failure names one. */
  readonly messageId: string | undefined;
  /** Meta's error code for the `failed` status. */
  readonly code: number;
}

/** The statuses of a send that no failure matches. */
const DEFAULT_PLAN: StatusPlan = ['sent', 'delivered', 'read'];

/** Failures waiting for a matching send, per status loop. */
const queuedFailures = new WeakMap<StatusLoop, QueuedFailure[]>();

const digitsOf = (value: string) => value.replace(/\D/g, '');

/**
 * A recipient as `simulate_loop` compares it: a phone number by its digits, a
 * business-scoped user id whole. A phone number has no letters and a user id
 * always has, so the letters tell them apart without a second guess.
 */
const comparableRecipient = (value: string) =>
  /[A-Za-z]/.test(value) ? value.trim() : digitsOf(value);

/** Who an accepted send went to, in the form {@link comparableRecipient} gives. */
function recipientOf(message: AcceptedMessage): string {
  const payload = message.payload;
  const { to, recipient } =
    typeof payload === 'object' && payload !== null
      ? (payload as Record<string, unknown>)
      : { to: undefined, recipient: undefined };
  if (typeof to === 'string') return comparableRecipient(to);
  return typeof recipient === 'string' ? comparableRecipient(recipient) : '';
}

/**
 * The plan for one send: one `failed` status when a queued failure matches it
 * (every field the failure names must match), which spends the failure;
 * otherwise sent, delivered and read.
 */
export function planFor(message: AcceptedMessage, queue: QueuedFailure[]): StatusPlan {
  const to = recipientOf(message);
  const index = queue.findIndex(
    (failure) =>
      (failure.to === undefined || failure.to === to) &&
      (failure.messageId === undefined || failure.messageId === message.id),
  );
  const failure = index < 0 ? undefined : queue.splice(index, 1)[0];
  return failure === undefined ? DEFAULT_PLAN : [{ status: 'failed', code: failure.code }];
}

/**
 * The server's status loop for an order and a URL, created on first use and
 * kept in `ctx.loops` under `` `${order} ${url}` `` for the server's lifetime, so
 * each call delivers only the statuses of sends accepted since the last one.
 */
function statusLoop(
  ctx: MynaContext,
  simulator: WebhookSimulator,
  graph: FakeGraphApi,
  url: string,
  order: 'forward' | 'reverse',
): { loop: StatusLoop; failures: QueuedFailure[] } {
  const key = `${order} ${url}`;
  const existing = ctx.loops.get(key);
  const failures = existing === undefined ? undefined : queuedFailures.get(existing);
  if (existing !== undefined && failures !== undefined) return { loop: existing, failures };
  const queue: QueuedFailure[] = [];
  const loop = simulator.loop(graph, url, { order, plan: (message) => planFor(message, queue) });
  queuedFailures.set(loop, queue);
  ctx.loops.set(key, loop);
  return { loop, failures: queue };
}

/** The message id and status a status webhook carries. */
function statusOf(payload: WebhookPayload): { messageId: string; status: string } {
  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      const value: unknown = change.value;
      const statuses =
        typeof value === 'object' && value !== null
          ? (value as Record<string, unknown>).statuses
          : undefined;
      const first: unknown = Array.isArray(statuses) ? statuses[0] : undefined;
      if (typeof first === 'object' && first !== null) {
        const { id, status } = first as Record<string, unknown>;
        return { messageId: String(id), status: String(status) };
      }
    }
  }
  return { messageId: '', status: 'unknown' };
}

/** `simulate_loop`: deliver the statuses of the dry run's accepted sends. */
export const simulateLoopTool = defineTool({
  name: 'simulate_loop',
  toolset: 'simulator',
  title: 'Deliver send statuses',
  description:
    'Dry run only: deliver the status webhooks (sent, delivered, read) of every message the fake Graph API accepted since the last call for this url and order, signed, to your local endpoint. failures turn the next matching send into one failed status with a Meta error code; a failure names the send by its to (a phone number, matched by digits) or its recipient (a business-scoped user id, matched whole), or by message id. Nothing runs in the background: call it again after more sends.',
  input: z.object({
    url: UrlSchema.optional(),
    order: z
      .enum(['forward', 'reverse'])
      .optional()
      .describe(
        'forward (the default) delivers sent, delivered, read; reverse delivers them back to front, to test out-of-order handling.',
      ),
    failures: z
      .array(
        z.object({
          to: z
            .string()
            .min(1)
            .optional()
            .describe(
              'Fail the next send to this recipient, as the send gave it in to or recipient: a phone number is matched by its digits, a business-scoped user id (such as US.abc123) whole.',
            ),
          messageId: z
            .string()
            .min(1)
            .optional()
            .describe('Fail the send with this message id (wamid.…).'),
          code: z
            .number()
            .int()
            .positive()
            .describe(
              'Meta’s error code on the failed status, e.g. 131026 (undeliverable) or 131047 (outside the 24-hour window).',
            ),
        }),
      )
      .optional()
      .describe(
        'Failures to apply: each names to, messageId or both, and applies once, to the next flush that sees a matching send.',
      ),
  }),
  output: z.object({
    url: z.string().describe('Where the statuses were delivered.'),
    delivered: z.number().int().describe('How many status webhooks were delivered.'),
    statuses: z
      .array(
        z.object({
          messageId: z.string().describe('The message the status is for.'),
          status: z.string().describe('sent, delivered, read or failed.'),
        }),
      )
      .describe('Each delivered status, in delivery order.'),
  }),
  hints: 'local-idempotent',
  sends: false,
  dryRunOnly: true,
  run: async (input, ctx) => {
    const graph = ctx.graph;
    if (graph === undefined) {
      throw new ToolFailure('dry_run_only', 'simulate_loop works only in a dry run.');
    }
    const url = targetUrl(ctx, input.url);
    const simulator = ctx.signingSimulator();
    const wanted = input.failures ?? [];
    const issues = wanted.flatMap((failure, index) =>
      failure.to === undefined && failure.messageId === undefined
        ? [{ path: ['failures', index], message: 'name the send to fail: to, messageId or both' }]
        : [],
    );
    if (issues.length > 0) {
      throw new ToolFailure('validation', 'Each failure must name a send.', { issues });
    }

    const { loop, failures } = statusLoop(ctx, simulator, graph, url, input.order ?? 'forward');
    for (const failure of wanted) {
      failures.push({
        to: failure.to === undefined ? undefined : comparableRecipient(failure.to),
        messageId: failure.messageId,
        code: failure.code,
      });
    }

    let results: DeliveryResult[];
    try {
      results = await loop.flush();
    } catch (error) {
      throw unreachable(
        url,
        'The statuses not delivered stay queued for the next simulate_loop call.',
        error,
      );
    }
    const statuses = results.map(({ payload }) => statusOf(payload));
    const refused = results.filter(({ status }) => !isSuccess(status));
    const first = refused[0];
    if (first !== undefined) {
      throw rejected(
        first.status,
        `The endpoint answered ${refused.length} of ${results.length} status webhooks with HTTP ${first.status}; they are not delivered again.`,
      );
    }

    const counts = new Map<string, number>();
    for (const { status } of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
    const tally = [...counts].map(([status, count]) => `${count} ${status}`).join(', ');
    const waiting =
      failures.length === 0
        ? ''
        : ` ${failures.length} ${failures.length === 1 ? 'failure waits' : 'failures wait'} for a matching send.`;
    return {
      structured: { url, delivered: results.length, statuses },
      summary:
        results.length === 0
          ? `No sends since the last call for this url; nothing to deliver.${waiting}`
          : `Delivered ${results.length} status webhooks (${tally}) to the endpoint.${waiting}`,
    };
  },
});

/** The tools of the `simulator` toolset, in `TOOL_NAMES` order. */
export const simulatorTools = [
  simulateEventTool,
  simulateBuildTool,
  simulateReplayTool,
  simulateLoopTool,
] as const;
