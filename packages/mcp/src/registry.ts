import { performance } from 'node:perf_hooks';
import { MetaApiError } from '@mynakit/cloud-api';
import * as z from 'zod';
import type { MynaMcpMode } from './config.js';
import { describe, type MynaContext, type ToolContext } from './context.js';
import {
  PROMPT_NAMES,
  type PromptName,
  RESOURCE_URIS,
  type ResourceUri,
  TOOL_NAMES,
  type ToolName,
  type Toolset,
  toolsetOf,
} from './names.js';
import {
  type FailureContext,
  metaMessage,
  renderError,
  renderSuccess,
  type ToolErrorBody,
  ToolFailure,
  timeoutErrorBody,
  toErrorBody,
} from './results.js';
import { Deadline, DeadlineExceeded, type Release } from './safety/gates.js';
import {
  type CallToolResult,
  type ContentBlock,
  type GetPromptResult,
  type McpServer,
  type PromptMessage,
  ProtocolError,
  ProtocolErrorCode,
  type ReadResourceResult,
  type ToolAnnotations,
} from './sdk.js';
import { toSendTarget } from './tools/inputs.js';

/**
 * The hint profiles of the tool table. Every tool sets all four hints from one
 * of them, because MCP's defaults (`destructiveHint: true`, `openWorldHint: true`)
 * would mislabel most tools. Hints are advice to clients; safety never rests on them.
 */
export type HintProfile =
  | 'read'
  | 'read-local'
  | 'send'
  | 'write'
  | 'write-idempotent'
  | 'destroy'
  | 'local'
  | 'local-idempotent';

/** The four annotations a hint profile sets. */
export interface ToolHints {
  /** The tool changes nothing. */
  readonly readOnlyHint: boolean;
  /** The tool may delete or replace something. */
  readonly destructiveHint: boolean;
  /** Calling it again with the same input has no further effect. */
  readonly idempotentHint: boolean;
  /** True when the call reaches Meta in live mode; the simulator tools reach only loopback. */
  readonly openWorldHint: boolean;
}

const hints = (
  readOnlyHint: boolean,
  destructiveHint: boolean,
  idempotentHint: boolean,
  openWorldHint: boolean,
): ToolHints => Object.freeze({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });

/** The annotations of each hint profile. */
export const HINTS: Readonly<Record<HintProfile, ToolHints>> = Object.freeze({
  read: hints(true, false, true, true),
  'read-local': hints(true, false, true, false),
  send: hints(false, false, false, true),
  write: hints(false, false, false, true),
  'write-idempotent': hints(false, false, true, true),
  destroy: hints(false, true, true, true),
  local: hints(false, false, false, false),
  'local-idempotent': hints(false, false, true, false),
});

/** A Zod object schema of any shape and strictness. */
export type AnyObjectSchema = z.ZodObject<z.core.$ZodShape, z.core.$ZodObjectConfig>;

/** The toolset a tool belongs to, or `always` for `doctor`. */
export type ToolGroup = Toolset | 'always';

/** What a tool's `run` returns. The server adds `mode` and renders the result. */
export interface ToolRunResult<O> {
  /** The structured content, without `mode`. Must satisfy the tool's output schema. */
  readonly structured: O;
  /** One line for the model: what happened, never a message body, caption or file content. */
  readonly summary: string;
  /** Blocks after the JSON, e.g. an image from `download_media`. */
  readonly extraContent?: ReadonlyArray<ContentBlock> | undefined;
}

/**
 * One tool: its name and toolset, what the model reads about it, its input and
 * output schemas, its hint profile, whether it sends a message, and its handler.
 */
export interface ToolDefinition<
  I extends AnyObjectSchema = AnyObjectSchema,
  O extends AnyObjectSchema = AnyObjectSchema,
> {
  /** One of `TOOL_NAMES`. */
  readonly name: ToolName;
  /** The tool's toolset, which must match `TOOLSETS`; `always` for `doctor`. */
  readonly toolset: ToolGroup;
  /** A short human title. */
  readonly title: string;
  /** What the tool does and when to use it, for the model. */
  readonly description: string;
  /** The input schema. Every field has a description; caps come from `LIMITS` and `MEDIA_TYPES`. */
  readonly input: I;
  /** The output schema, without `mode`, which the server adds. */
  readonly output: O;
  /** The hint profile from the tool table. */
  readonly hints: HintProfile;
  /**
   * The tool sends a message to `input.to` or `input.recipient`: the allow list
   * and the send window apply, and an outcome that cannot be known becomes
   * `delivery_unknown`.
   */
  readonly sends: boolean;
  /**
   * The tool works only in a dry run, because it needs the fake Graph API. In
   * live mode the server answers `dry_run_only` without running it.
   */
  readonly dryRunOnly?: boolean | undefined;
  /**
   * Do the work. Throw cloud-api's errors as they come, or a `ToolFailure` for
   * a refusal of the tool's own; the server turns either into an error result.
   */
  run(input: z.output<I>, ctx: ToolContext): Promise<ToolRunResult<z.output<O>>>;
}

/** A tool definition of any schema. */
export type AnyToolDefinition = ToolDefinition<AnyObjectSchema, AnyObjectSchema>;

/**
 * Define a tool. Checks, when the module loads, that the name, toolset and
 * hint profile agree with the tool table, and that a tool that sends has a
 * `to` or a `recipient` field.
 *
 * @throws {Error} for a definition that contradicts the tool table.
 */
export function defineTool<I extends AnyObjectSchema, O extends AnyObjectSchema>(
  definition: ToolDefinition<I, O>,
): ToolDefinition<I, O> {
  const expected = toolsetOf(definition.name) ?? 'always';
  if (!(TOOL_NAMES as ReadonlyArray<string>).includes(definition.name)) {
    throw new Error(`Tool ${definition.name} is not in TOOL_NAMES`);
  }
  if (definition.toolset !== expected) {
    throw new Error(`Tool ${definition.name} belongs to ${expected}, not ${definition.toolset}`);
  }
  if (!Object.hasOwn(HINTS, definition.hints)) {
    throw new Error(`Tool ${definition.name} has an unknown hint profile`);
  }
  if (
    definition.sends &&
    (definition.hints !== 'send' ||
      !('to' in definition.input.shape || 'recipient' in definition.input.shape))
  ) {
    throw new Error(
      `Tool ${definition.name} sends, so it needs the send profile and a to or recipient field`,
    );
  }
  return Object.freeze({ ...definition });
}

/** The context a resource read runs with. */
export interface ResourceContext extends MynaContext {
  /** Aborts when the client cancels the read. */
  readonly signal: AbortSignal;
}

/** One resource: always `application/json`, returned as one text content. */
export interface ResourceDefinition {
  /** One of `RESOURCE_URIS`. */
  readonly uri: ResourceUri;
  /** A short name, e.g. `limits`. */
  readonly name: string;
  /** A short human title. */
  readonly title: string;
  /** What the resource holds. */
  readonly description: string;
  /** Whether this server lists (and serves) the resource. */
  listed(ctx: MynaContext): boolean;
  /** The resource's content, as a JSON value. Throw to fail the read. */
  read(ctx: ResourceContext): Promise<unknown>;
}

/** Define a resource. */
export function defineResource(definition: ResourceDefinition): ResourceDefinition {
  if (!(RESOURCE_URIS as ReadonlyArray<string>).includes(definition.uri)) {
    throw new Error(`Resource ${definition.uri} is not in RESOURCE_URIS`);
  }
  return Object.freeze({ ...definition });
}

/** What a prompt's `get` returns. */
export interface PromptResult {
  /** A description of this particular rendering, when it helps. */
  readonly description?: string | undefined;
  /** The messages, usually one user message. */
  readonly messages: ReadonlyArray<PromptMessage>;
}

/** One prompt. Its arguments are strings; an invalid one is a JSON-RPC error -32602. */
export interface PromptDefinition<A extends AnyObjectSchema = AnyObjectSchema> {
  /** One of `PROMPT_NAMES`. */
  readonly name: PromptName;
  /** A short human title. */
  readonly title: string;
  /** What the prompt is for. */
  readonly description: string;
  /** The arguments, each a string field with a description. */
  readonly args: A;
  /** Render the prompt. */
  get(args: z.output<A>, ctx: MynaContext): Promise<PromptResult> | PromptResult;
}

/** A prompt definition of any argument schema. */
export type AnyPromptDefinition = PromptDefinition<AnyObjectSchema>;

/** Define a prompt. */
export function definePrompt<A extends AnyObjectSchema>(
  definition: PromptDefinition<A>,
): PromptDefinition<A> {
  if (!(PROMPT_NAMES as ReadonlyArray<string>).includes(definition.name)) {
    throw new Error(`Prompt ${definition.name} is not in PROMPT_NAMES`);
  }
  return Object.freeze({ ...definition });
}

/** The tools a context serves, toolsets applied, in `TOOL_NAMES` order. */
export function enabledTools(ctx: MynaContext): ReadonlyArray<AnyToolDefinition> {
  const toolsets = new Set<ToolGroup>(['always', ...ctx.settings.toolsets]);
  return inOrder(ctx.catalog.tools, TOOL_NAMES, (tool) => tool.name).filter((tool) =>
    toolsets.has(tool.toolset),
  );
}

/** The resources a context lists, in `RESOURCE_URIS` order. */
export function enabledResources(ctx: MynaContext): ReadonlyArray<ResourceDefinition> {
  return inOrder(ctx.catalog.resources, RESOURCE_URIS, (resource) => resource.uri).filter(
    (resource) => resource.listed(ctx),
  );
}

/**
 * Register every enabled tool, every listed resource and every prompt of the
 * context's catalog on `server`, in the order of the name lists.
 */
export function registerAll(server: McpServer, ctx: MynaContext): void {
  for (const tool of enabledTools(ctx)) registerTool(server, ctx, tool);
  for (const resource of enabledResources(ctx)) registerResource(server, ctx, resource);
  for (const prompt of inOrder(ctx.catalog.prompts, PROMPT_NAMES, (p) => p.name)) {
    registerPrompt(server, ctx, prompt);
  }
}

const MODE_FIELD = {
  mode: z
    .enum(['live', 'dry_run'])
    .describe('live: the call reached Meta. dry_run: it reached the in-process fake Graph API.'),
};

function registerTool(server: McpServer, ctx: MynaContext, tool: AnyToolDefinition): void {
  const annotations: ToolAnnotations = { ...HINTS[tool.hints] };
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.input,
      outputSchema: tool.output.extend(MODE_FIELD),
      annotations,
    },
    (input, extra) => callTool(ctx, tool, input, extra.mcpReq.signal),
  );
}

/**
 * Run one tool call through the server's pipeline, after the SDK has validated
 * the input against the schema:
 *
 * 1. a cancellation check, and the dry-run check of a tool that needs the fake;
 * 2. for a tool that sends, the allow list, then the send window;
 * 3. for a tool that reaches the Graph API, a concurrency slot, inside the call's time;
 * 4. the handler, raced against the tool timeout;
 * 5. rendering, redaction and one log line.
 *
 * It never throws: every failure becomes an error result.
 */
export async function callTool(
  ctx: MynaContext,
  tool: AnyToolDefinition,
  input: unknown,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const startedAt = performance.now();
  const failure: FailureContext = { tool: tool.name, mode: ctx.mode, sends: tool.sends };
  let result: CallToolResult;
  let outcome: string;
  let detail = '';
  try {
    const run = await runTool(ctx, tool, input as Record<string, unknown>, signal);
    const structured = { mode: ctx.mode, ...run.structured } as Record<string, unknown>;
    result = renderSuccess(structured, run.summary, ctx.mode, run.extraContent);
    outcome = 'ok';
    detail = idsOf(structured);
  } catch (error) {
    const body =
      error instanceof TimedOut
        ? timeoutErrorBody(failure, error.requestStarted, error.timeoutMs)
        : toErrorBody(error, failure);
    result = renderError(body);
    outcome = body.kind;
    detail = errorDetail(body);
    if (body.kind === 'internal') ctx.log.error(`tool ${tool.name} failed: ${describe(error)}`);
  }
  const elapsed = Math.round(performance.now() - startedAt);
  ctx.log.info(`tool ${tool.name} ${outcome} ${elapsed}ms${detail}`);
  return ctx.redactor.value(result);
}

/** The run timed out; `requestStarted` says whether the handler had begun. */
class TimedOut extends Error {
  readonly timeoutMs: number;
  readonly requestStarted: boolean;

  constructor(timeoutMs: number, requestStarted: boolean) {
    super(`Timed out after ${timeoutMs} ms`);
    this.timeoutMs = timeoutMs;
    this.requestStarted = requestStarted;
  }
}

async function runTool(
  ctx: MynaContext,
  tool: AnyToolDefinition,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolRunResultOf> {
  if (signal.aborted) throw cancelled();
  if (ctx.closed) throw new ToolFailure('internal', 'The server is closing.');
  if (tool.dryRunOnly === true && ctx.mode !== 'dry_run') {
    throw new ToolFailure(
      'dry_run_only',
      `${tool.name} works only in a dry run, where the server holds the fake Graph API.`,
      { hint: 'Start the server with MYNA_MCP_DRY_RUN=1 or --dry-run to use it.' },
    );
  }
  if (tool.sends) admitSend(ctx, input);

  const deadline = new Deadline(ctx.settings.toolTimeoutMs);
  let release: Release | undefined;
  let started = false;
  try {
    if (HINTS[tool.hints].openWorldHint) {
      const waiting = AbortSignal.any([signal, deadline.signal]);
      try {
        release = await ctx.gate.acquire(waiting);
      } catch (error) {
        if (deadline.expired) throw new TimedOut(deadline.timeoutMs, false);
        throw signal.aborted ? cancelled() : error;
      }
      if (signal.aborted) throw cancelled();
    }
    started = true;
    const work = tool.run(input, { ...ctx, tool: tool.name, signal });
    const slot = release;
    release = undefined;
    // The slot is held until the work itself settles, even after a timeout:
    // the Graph call cannot be stopped, so it still counts as in flight.
    void work.then(
      () => slot?.(),
      () => slot?.(),
    );
    try {
      return await deadline.race(work);
    } catch (error) {
      if (error instanceof DeadlineExceeded) {
        void work.then(
          () => ctx.log.warn(`tool ${tool.name}: a result after the timeout was discarded`),
          (late: unknown) =>
            ctx.log.warn(
              `tool ${tool.name}: a failure after the timeout was discarded: ${describe(late)}`,
            ),
        );
        throw new TimedOut(deadline.timeoutMs, started);
      }
      throw error;
    }
  } finally {
    deadline.cancel();
    release?.();
  }
}

type ToolRunResultOf = ToolRunResult<Record<string, unknown>>;

function admitSend(ctx: MynaContext, input: Record<string, unknown>): void {
  // The SDK has refused a call that names neither or both before a handler runs,
  // but `callTool` is exported and can receive input nobody validated, so the
  // rule is enforced here too rather than trusted.
  const target = toSendTarget({
    to: typeof input.to === 'string' ? input.to : undefined,
    recipient: typeof input.recipient === 'string' ? input.recipient : undefined,
  });
  const allowList = ctx.settings.allowList;
  if (allowList !== undefined && !allowList.allows(target)) {
    throw new ToolFailure(
      'recipient_not_allowed',
      'This recipient is not on the allow list, so nothing was sent to it.',
      {
        hint: 'To allow it, add the phone number or business-scoped user id to MYNA_MCP_ALLOWED_RECIPIENTS (or --allowed-recipients) and restart the server.',
      },
    );
  }
  const decision = ctx.sendWindow.take();
  if (!decision.ok) {
    throw new ToolFailure(
      'local_rate_limit',
      `The server's limit of ${ctx.settings.maxSendsPerMinute} sends a minute is reached.`,
      { retryAfterMs: decision.retryAfterMs },
    );
  }
}

function cancelled(): ToolFailure {
  return new ToolFailure('timeout', 'The client cancelled the call before it started.');
}

function idsOf(structured: Record<string, unknown>): string {
  for (const key of ['messageId', 'mediaId'] as const) {
    const value = structured[key];
    if (typeof value === 'string') return ` ${key}=${value}`;
  }
  return '';
}

function errorDetail(body: ToolErrorBody): string {
  return body.code === undefined
    ? ''
    : ` code=${body.code}${body.subcode === undefined ? '' : `/${body.subcode}`}`;
}

function registerResource(server: McpServer, ctx: MynaContext, resource: ResourceDefinition): void {
  server.registerResource(
    resource.name,
    resource.uri,
    { title: resource.title, description: resource.description, mimeType: 'application/json' },
    async (uri, extra): Promise<ReadResourceResult> => {
      const startedAt = performance.now();
      let outcome = 'ok';
      try {
        const value = await readResource(ctx, resource, extra.mcpReq.signal);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: 'application/json',
              text: ctx.redactor.text(JSON.stringify(value)),
            },
          ],
        };
      } catch (error) {
        outcome = 'failed';
        throw protocolErrorFor(ctx, `resource ${resource.uri}`, error, ctx.mode);
      } finally {
        const elapsed = Math.round(performance.now() - startedAt);
        ctx.log.info(`resource ${resource.uri} ${outcome} ${elapsed}ms`);
      }
    },
  );
}

async function readResource(
  ctx: MynaContext,
  resource: ResourceDefinition,
  signal: AbortSignal,
): Promise<unknown> {
  const deadline = new Deadline(ctx.settings.toolTimeoutMs);
  let release: Release | undefined;
  try {
    release = await ctx.gate.acquire(AbortSignal.any([signal, deadline.signal]));
    const work = resource.read({ ...ctx, signal });
    const slot = release;
    release = undefined;
    void work.then(
      () => slot(),
      () => slot(),
    );
    return await deadline.race(work);
  } catch (error) {
    if (deadline.expired) {
      throw new ToolFailure('timeout', `The read did not finish within ${deadline.timeoutMs} ms.`);
    }
    throw error;
  } finally {
    deadline.cancel();
    release?.();
  }
}

function registerPrompt(server: McpServer, ctx: MynaContext, prompt: AnyPromptDefinition): void {
  server.registerPrompt(
    prompt.name,
    { title: prompt.title, description: prompt.description, argsSchema: prompt.args },
    async (args): Promise<GetPromptResult> => {
      try {
        const rendered = await prompt.get(args, ctx);
        return ctx.redactor.value({
          ...(rendered.description === undefined ? {} : { description: rendered.description }),
          messages: [...rendered.messages],
        });
      } catch (error) {
        throw protocolErrorFor(ctx, `prompt ${prompt.name}`, error, ctx.mode);
      }
    },
  );
}

/**
 * A JSON-RPC error for a failed resource read or prompt: Meta's code and
 * category when Meta answered, the failure's own message for a refusal of
 * Myna's, and nothing more for anything unexpected. Always redacted.
 */
function protocolErrorFor(
  ctx: MynaContext,
  what: string,
  error: unknown,
  mode: MynaMcpMode,
): ProtocolError {
  if (error instanceof ProtocolError) {
    return new ProtocolError(error.code, ctx.redactor.text(error.message));
  }
  let message: string;
  if (error instanceof MetaApiError) {
    const code = error.subcode === undefined ? `${error.code}` : `${error.code}/${error.subcode}`;
    message = `Meta error ${code} (${error.category}): ${metaMessage(error)}`;
  } else if (error instanceof ToolFailure) {
    message = error.message;
  } else {
    const body = toErrorBody(error, { tool: what, mode, sends: false });
    message = body.kind === 'internal' ? 'internal error; see the server log' : body.message;
    if (body.kind === 'internal') ctx.log.error(`${what} failed: ${describe(error)}`);
  }
  return new ProtocolError(ProtocolErrorCode.InternalError, ctx.redactor.text(message));
}

function inOrder<T, N extends string>(
  items: ReadonlyArray<T>,
  order: ReadonlyArray<N>,
  nameOf: (item: T) => string,
): T[] {
  const rank = (item: T) => {
    const index = (order as ReadonlyArray<string>).indexOf(nameOf(item));
    return index < 0 ? order.length : index;
  };
  return [...items].sort((a, b) => rank(a) - rank(b));
}
