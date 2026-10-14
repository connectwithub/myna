import {
  type ErrorCategory,
  MetaApiError,
  NetworkError,
  type SendTarget,
  type SentMessage,
  UnexpectedResponseError,
  ValidationError,
  type ValidationIssue,
} from '@mynakit/cloud-api';
import * as z from 'zod';
import type { MynaMcpMode } from './config.js';
import { hintForMetaError } from './knowledge/error-notes.js';
import type { CallToolResult, ContentBlock } from './sdk.js';

/**
 * Why a tool call failed. Every error result names one; `retryable` in the
 * body is the server's advice on whether the same call could succeed later.
 *
 * - `meta`: Meta answered with its error object. For a send, nothing was sent.
 * - `delivery_unknown`: a send may or may not have reached Meta. Never resend it automatically.
 * - `network`: a call that is not a send got no answer from the Graph API.
 * - `validation`: the input failed a check after the schema's own.
 * - `recipient_not_allowed`: `to` or `recipient` is not on the allow list.
 * - `local_rate_limit`: the server's own send window is full.
 * - `config`: a setting the tool needs is missing.
 * - `dry_run_only`: the tool works only in dry-run mode.
 * - `path_not_allowed`: a path leads outside the root directory.
 * - `file`: a missing file, an existing `saveTo`, or a file over its cap.
 * - `url_not_loopback`: a simulated webhook would leave this machine.
 * - `endpoint_rejected`: the local webhook endpoint answered with a status other than 2xx.
 * - `timeout`: the call ran out of time, or was cancelled before it started.
 * - `internal`: anything else; the server log has the details.
 */
export type ToolErrorKind =
  | 'meta'
  | 'delivery_unknown'
  | 'network'
  | 'validation'
  | 'recipient_not_allowed'
  | 'local_rate_limit'
  | 'config'
  | 'dry_run_only'
  | 'path_not_allowed'
  | 'file'
  | 'url_not_loopback'
  | 'endpoint_rejected'
  | 'timeout'
  | 'internal';

/** Every error kind, in the order of {@link ToolErrorKind}'s list. */
export const TOOL_ERROR_KINDS: ReadonlyArray<ToolErrorKind> = Object.freeze([
  'meta',
  'delivery_unknown',
  'network',
  'validation',
  'recipient_not_allowed',
  'local_rate_limit',
  'config',
  'dry_run_only',
  'path_not_allowed',
  'file',
  'url_not_loopback',
  'endpoint_rejected',
  'timeout',
  'internal',
]);

/**
 * The JSON body of an error result, in `content[1]` as `{ error: ToolErrorBody }`.
 * Error results carry no `structuredContent`.
 */
export interface ToolErrorBody {
  /** Why the call failed. */
  readonly kind: ToolErrorKind;
  /** What happened, in a sentence. */
  readonly message: string;
  /** Whether the same call could succeed later. Always false for `delivery_unknown`. */
  readonly retryable: boolean;
  /** The tool that failed. */
  readonly tool: string;
  /** `live` when the call reached Meta, `dry_run` when it reached the in-process fake. */
  readonly mode: MynaMcpMode;
  /** On a send: true only when the message may have been sent. */
  readonly deliveryUnknown?: boolean;
  /** Meta's error code. */
  readonly code?: number;
  /** Meta's `error_subcode`. */
  readonly subcode?: number;
  /** The category Myna puts Meta's code in. */
  readonly category?: ErrorCategory;
  /** Meta's `error_data.details`. */
  readonly details?: string;
  /** Meta's trace id, for a support request. */
  readonly fbtraceId?: string;
  /** The HTTP status of the failed response, when there was one. */
  readonly httpStatus?: number;
  /** How long to wait before trying again, when known. */
  readonly retryAfterMs?: number;
  /** For `validation`: each problem with its path. */
  readonly issues?: ReadonlyArray<{
    /** Where the problem is, e.g. `['buttons', 1, 'id']`. */
    readonly path: ReadonlyArray<string | number>;
    /** What is wrong there. */
    readonly message: string;
  }>;
  /** What to check next. */
  readonly hint?: string;
}

/**
 * What a send tool returns when Meta accepted the message. Acceptance is not
 * delivery: `delivered` and `read` arrive later as status webhooks.
 */
export interface SendResult {
  /** `live` or `dry_run`. */
  readonly mode: MynaMcpMode;
  /** Meta accepted the message. */
  readonly accepted: true;
  /** The outcome is known. A send whose outcome is unknown is an error result instead. */
  readonly deliveryUnknown: false;
  /** Meta's message id (`wamid.…`); status webhooks for the message carry it. */
  readonly messageId: string;
  /** The recipient's phone number as the call gave it, when it sent by `to`. */
  readonly to?: string;
  /** The recipient's business-scoped user id as the call gave it, when it sent by `recipient`. */
  readonly recipient?: string;
  /** The recipient's WhatsApp id as Meta resolved it, when Meta reported one for a send by `to`. */
  readonly waId?: string;
  /** The recipient's business-scoped user id as Meta reported it, for a send by `recipient`. */
  readonly userId?: string;
  /** Meta's acceptance state, for message types that report one. */
  readonly messageStatus?: string;
}

/** The status of one `doctor` check. Only `fail` makes the report not `ok`. */
export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'skip' | 'info';

/** One check of the `doctor` tool. No check reports any part of a secret. */
export interface DoctorCheck {
  /** Which check, e.g. `token` or `phone_number`. */
  readonly id: string;
  /** Its outcome. */
  readonly status: DoctorCheckStatus;
  /** What it found. */
  readonly message: string;
  /** What to do about it, when there is something to do. */
  readonly hint?: string;
}

/** What the `doctor` tool returns. */
export interface DoctorReport {
  /** `live` or `dry_run`. */
  readonly mode: MynaMcpMode;
  /** False exactly when a check failed. */
  readonly ok: boolean;
  /** Every check, in a fixed order. */
  readonly checks: ReadonlyArray<DoctorCheck>;
}

/** Longest summary in `content[0]`, in characters. */
export const SUMMARY_MAX_LENGTH = 300;

/** The prefix of every summary in dry-run mode. */
export const DRY_RUN_PREFIX = '[dry run] ';

/** Options of a {@link ToolFailure}: the fields of the error body it becomes. */
export interface ToolFailureInit {
  /** Override the kind's default advice on retrying. */
  readonly retryable?: boolean | undefined;
  /** What to check next. */
  readonly hint?: string | undefined;
  /** An HTTP status, e.g. the one a webhook endpoint answered with. */
  readonly httpStatus?: number | undefined;
  /** How long to wait before trying again. */
  readonly retryAfterMs?: number | undefined;
  /** Problems with their paths, for `validation`. */
  readonly issues?: ReadonlyArray<ValidationIssue> | undefined;
  /** The error behind this one, for the log. */
  readonly cause?: unknown;
}

const RETRYABLE_BY_DEFAULT: ReadonlySet<ToolErrorKind> = new Set([
  'network',
  'local_rate_limit',
  'timeout',
]);

/**
 * A failure a tool reports on purpose. Throw it from a tool's `run` (or a
 * helper) and the server renders it as an error result of that kind:
 *
 * ```ts
 * throw new ToolFailure('config', 'The template tools need WHATSAPP_BUSINESS_ACCOUNT_ID.');
 * ```
 */
export class ToolFailure extends Error {
  /** The error kind of the result. */
  readonly kind: ToolErrorKind;
  /** Whether the same call could succeed later. */
  readonly retryable: boolean;
  /** What to check next. */
  readonly hint: string | undefined;
  /** An HTTP status, when one belongs to the failure. */
  readonly httpStatus: number | undefined;
  /** How long to wait before trying again. */
  readonly retryAfterMs: number | undefined;
  /** Problems with their paths. */
  readonly issues: ReadonlyArray<ValidationIssue>;

  constructor(kind: ToolErrorKind, message: string, init: ToolFailureInit = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'ToolFailure';
    this.kind = kind;
    this.retryable = init.retryable ?? RETRYABLE_BY_DEFAULT.has(kind);
    this.hint = init.hint;
    this.httpStatus = init.httpStatus;
    this.retryAfterMs = init.retryAfterMs;
    this.issues = init.issues ?? [];
  }
}

/** Where a failed call stood, which decides how an error is reported. */
export interface FailureContext {
  /** The tool that failed. */
  readonly tool: string;
  /** The server's mode. */
  readonly mode: MynaMcpMode;
  /** The tool sends a message. */
  readonly sends: boolean;
}

/**
 * The error body for anything a tool call threw. Meta's errors keep their code,
 * category and details; a send whose outcome cannot be known becomes
 * `delivery_unknown`; anything unexpected becomes `internal`, with no detail.
 */
export function toErrorBody(error: unknown, context: FailureContext): ToolErrorBody {
  const base = { tool: context.tool, mode: context.mode };
  const sendFlag = (unknown: boolean) => (context.sends ? { deliveryUnknown: unknown } : {});

  if (error instanceof ToolFailure) {
    return {
      kind: error.kind,
      message: error.message,
      retryable: error.kind === 'delivery_unknown' ? false : error.retryable,
      ...base,
      ...sendFlag(error.kind === 'delivery_unknown'),
      ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      ...(error.issues.length === 0 ? {} : { issues: error.issues.map(plainIssue) }),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
    };
  }
  if (error instanceof MetaApiError) {
    return {
      kind: 'meta',
      message: metaMessage(error),
      retryable: error.retryable,
      ...base,
      ...sendFlag(false),
      code: error.code,
      ...(error.subcode === undefined ? {} : { subcode: error.subcode }),
      category: error.category,
      ...(error.details === undefined ? {} : { details: error.details }),
      ...(error.fbtraceId === undefined ? {} : { fbtraceId: error.fbtraceId }),
      ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      hint: hintForMetaError(error.code, error.subcode, error.category),
    };
  }
  if (error instanceof NetworkError) {
    // A send that got no answer may have reached Meta; any other call can be repeated.
    const unknown = context.sends;
    return {
      kind: unknown ? 'delivery_unknown' : 'network',
      message: unknown
        ? 'The send got no answer from Meta, so whether it was sent is unknown.'
        : 'The Graph API did not answer.',
      retryable: !unknown,
      ...base,
      ...sendFlag(unknown),
      ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
    };
  }
  if (error instanceof UnexpectedResponseError && context.sends) {
    return {
      kind: 'delivery_unknown',
      message: 'Meta answered the send without a message id, so whether it was sent is unknown.',
      retryable: false,
      ...base,
      ...sendFlag(true),
      httpStatus: error.httpStatus,
    };
  }
  if (error instanceof ValidationError) {
    return {
      kind: 'validation',
      message: error.message,
      retryable: false,
      ...base,
      ...sendFlag(false),
      issues: error.issues.map(plainIssue),
    };
  }
  return {
    kind: 'internal',
    message: 'internal error; see the server log',
    retryable: false,
    ...base,
    ...sendFlag(false),
  };
}

/** The error body of a call that ran out of time, before or after its request started. */
export function timeoutErrorBody(
  context: FailureContext,
  requestStarted: boolean,
  timeoutMs: number,
): ToolErrorBody {
  if (context.sends && requestStarted) {
    return {
      kind: 'delivery_unknown',
      message: `The send did not finish within ${timeoutMs} ms, so whether it was sent is unknown.`,
      retryable: false,
      tool: context.tool,
      mode: context.mode,
      deliveryUnknown: true,
    };
  }
  return {
    kind: 'timeout',
    message: `The call did not finish within ${timeoutMs} ms.`,
    retryable: true,
    tool: context.tool,
    mode: context.mode,
    ...(context.sends ? { deliveryUnknown: false } : {}),
  };
}

const RESEND_RULE =
  'Do not resend automatically: check the recipient’s chat or wait for a status webhook, because a resend may deliver twice.';

/** The one-line summary of an error result, without the dry-run prefix. */
export function summarizeError(body: ToolErrorBody): string {
  const nothingSent = body.deliveryUnknown === false ? ' Nothing was sent.' : '';
  switch (body.kind) {
    case 'meta': {
      const code = body.subcode === undefined ? `${body.code}` : `${body.code}/${body.subcode}`;
      const details = body.details === undefined ? '' : ` (${body.details})`;
      const hint = body.hint === undefined ? '' : ` ${body.hint}`;
      return `Meta error ${code}, ${body.category}: ${withoutFinalStop(body.message)}${details}.${nothingSent}${hint}`;
    }
    case 'delivery_unknown':
      return `Delivery unknown: ${body.message} ${RESEND_RULE}`;
    case 'validation': {
      const issues = (body.issues ?? [])
        .map(
          (issue) =>
            `${issue.path.length === 0 ? '(input)' : issue.path.join('.')}: ${issue.message}`,
        )
        .join('; ');
      return `Invalid input: ${issues === '' ? body.message : issues}.${nothingSent}`;
    }
    case 'local_rate_limit': {
      const wait =
        body.retryAfterMs === undefined
          ? ''
          : ` Try again in ${Math.ceil(body.retryAfterMs / 1000)} s.`;
      return `${body.message}${nothingSent}${wait}`;
    }
    case 'internal':
      return `Internal error; see the server log.${nothingSent}`;
    default: {
      const hint = body.hint === undefined ? '' : ` ${body.hint}`;
      return `${body.message}${nothingSent}${hint}`;
    }
  }
}

/** `text` with the dry-run prefix in dry-run mode, cut to {@link SUMMARY_MAX_LENGTH}. */
export function finishSummary(text: string, mode: MynaMcpMode): string {
  const full = mode === 'dry_run' ? `${DRY_RUN_PREFIX}${text}` : text;
  return full.length <= SUMMARY_MAX_LENGTH ? full : `${full.slice(0, SUMMARY_MAX_LENGTH - 1)}…`;
}

/**
 * A success result: the summary, then the structured content as JSON, then any
 * extra blocks. `structured` already carries `mode`.
 */
export function renderSuccess(
  structured: Readonly<Record<string, unknown>>,
  summary: string,
  mode: MynaMcpMode,
  extraContent: ReadonlyArray<ContentBlock> = [],
): CallToolResult {
  return {
    content: [
      { type: 'text', text: finishSummary(summary, mode) },
      { type: 'text', text: JSON.stringify(structured) },
      ...extraContent,
    ],
    structuredContent: { ...structured },
  };
}

/** An error result: the summary, then `{ error }` as JSON, and no structured content. */
export function renderError(body: ToolErrorBody): CallToolResult {
  return {
    isError: true,
    content: [
      { type: 'text', text: finishSummary(summarizeError(body), body.mode) },
      { type: 'text', text: JSON.stringify({ error: body }) },
    ],
  };
}

/** The output schema of every send tool, without `mode`, which the server adds. */
export const SendResultSchema = z.object({
  accepted: z.literal(true).describe('Meta accepted the message.'),
  deliveryUnknown: z
    .literal(false)
    .describe('The outcome is known; an unknown outcome is an error result.'),
  messageId: z.string().describe('Meta’s message id (wamid.…); status webhooks carry it.'),
  to: z
    .string()
    .optional()
    .describe('The recipient’s phone number as the call gave it; absent for a send by recipient.'),
  recipient: z
    .string()
    .optional()
    .describe(
      'The recipient’s business-scoped user id as the call gave it; absent for a send by to.',
    ),
  waId: z
    .string()
    .optional()
    .describe('The recipient’s WhatsApp id, when Meta reported one for a send by to.'),
  userId: z
    .string()
    .optional()
    .describe(
      'The recipient’s business-scoped user id as Meta reported it, for a send by recipient.',
    ),
  messageStatus: z
    .string()
    .optional()
    .describe('Meta’s acceptance state, for message types that report one.'),
});

/**
 * The structured result of an accepted send, without `mode`: the target the
 * call used, as it gave it, and whichever id Meta returned for it.
 */
export function toSendResult(sent: SentMessage, target: SendTarget): Omit<SendResult, 'mode'> {
  return {
    accepted: true,
    deliveryUnknown: false,
    messageId: sent.id,
    ...(target.to === undefined ? {} : { to: target.to }),
    ...(target.recipient === undefined ? {} : { recipient: target.recipient }),
    ...(sent.waId === undefined ? {} : { waId: sent.waId }),
    ...(sent.userId === undefined ? {} : { userId: sent.userId }),
    ...(sent.messageStatus === undefined ? {} : { messageStatus: sent.messageStatus }),
  };
}

/**
 * The summary of an accepted send: what was sent and its id, never its content.
 *
 * @param what What was sent, e.g. `Text message`.
 */
export function sendSummary(what: string, sent: SentMessage): string {
  return `${what} accepted as ${sent.id}. Acceptance is not delivery: delivered and read arrive as status webhooks.`;
}

/** Meta's own message for an error, without the code cloud-api appends to it. */
export function metaMessage(error: MetaApiError): string {
  const original = error.body?.message;
  if (typeof original === 'string' && original !== '') return original;
  return error.message.replace(/ \(Meta error \d+(?:\/\d+)?\)$/, '');
}

function withoutFinalStop(text: string): string {
  return text.endsWith('.') ? text.slice(0, -1) : text;
}

function plainIssue(issue: ValidationIssue): {
  path: Array<string | number>;
  message: string;
} {
  return {
    path: issue.path.map((key) => (typeof key === 'number' ? key : String(key))),
    message: issue.message,
  };
}
