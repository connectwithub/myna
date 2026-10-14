import { DEFAULT_GRAPH_API_VERSION, MetaApiError, NetworkError } from '@mynakit/cloud-api';
import * as z from 'zod';
import { describe, type MynaContext } from '../context.js';
import { hintForMetaError } from '../knowledge/error-notes.js';
import { defineTool } from '../registry.js';
import { type DoctorCheck, type DoctorCheckStatus, metaMessage } from '../results.js';
import { isLoopbackUrl } from '../safety/loopback.js';

/** The checks of `doctor`, in the order it runs and reports them. */
export const DOCTOR_CHECK_IDS = [
  'mode',
  'token',
  'phone_number_id',
  'business_account_id',
  'phone_number',
  'templates',
  'graph_api_version',
  'allow_list',
  'app_secret',
  'webhook_url',
] as const;

/** The id of one `doctor` check. */
export type DoctorCheckId = (typeof DOCTOR_CHECK_IDS)[number];

/** A check's outcome before its id is attached. */
export type DoctorFinding = Omit<DoctorCheck, 'id'>;

/**
 * One `doctor` check. A check sees the findings of the checks before it, so a
 * network check can skip itself when the setting it needs failed offline.
 * Checks make GET requests only, and no finding reports any part of a secret.
 */
export interface DoctorCheckDefinition {
  /** Which check. */
  readonly id: DoctorCheckId;
  /** Run the check. It may throw; `doctor` then reports a failure and logs the error. */
  run(ctx: MynaContext, earlier: ReadonlyMap<DoctorCheckId, DoctorFinding>): Promise<DoctorFinding>;
}

/** How long the webhook URL may take to answer a GET. */
const WEBHOOK_PROBE_TIMEOUT_MS = 3_000;

/** The shape of a Meta access token, as cloud-api's fixture guard matches it. */
const ACCESS_TOKEN_SHAPE = /^EAA[A-Za-z0-9]{20,}$/;

const DIGITS = /^\d+$/;

const PERMISSION_HINT =
  'The token lacks a permission this call needs: give it whatsapp_business_messaging and whatsapp_business_management for this number and its business account.';

const finding = (status: DoctorCheckStatus, message: string, hint?: string): DoctorFinding =>
  hint === undefined ? { status, message } : { status, message, hint };

/** Every check, in {@link DOCTOR_CHECK_IDS} order. */
export const DOCTOR_CHECKS: ReadonlyArray<DoctorCheckDefinition> = Object.freeze([
  {
    id: 'mode',
    run: async (ctx) =>
      ctx.mode === 'dry_run'
        ? finding(
            'info',
            `Dry run: an in-process fake Graph API at ${ctx.graph?.baseUrl ?? 'an unknown address'}; nothing reaches Meta.`,
          )
        : finding('info', `Live: calls reach Meta's Graph API ${ctx.settings.graphApiVersion}.`),
  },
  {
    id: 'token',
    run: async (ctx) => checkToken(ctx),
  },
  {
    id: 'phone_number_id',
    run: async (ctx) => {
      const id = ctx.settings.phoneNumberId;
      if (id === undefined) {
        return ctx.mode === 'dry_run'
          ? finding(
              'skip',
              'No phone-number id is configured; the dry run uses the fake’s.',
              'Live mode needs WHATSAPP_PHONE_NUMBER_ID.',
            )
          : finding('fail', 'No phone-number id is configured.', 'Set WHATSAPP_PHONE_NUMBER_ID.');
      }
      return DIGITS.test(id)
        ? finding('pass', `The phone-number id ${id} is digits only.`)
        : finding(
            'fail',
            'The phone-number id is not digits only.',
            'WHATSAPP_PHONE_NUMBER_ID is the id WhatsApp Manager shows for the number, not the phone number itself.',
          );
    },
  },
  {
    id: 'business_account_id',
    run: async (ctx) => {
      const id = ctx.settings.businessAccountId;
      if (id === undefined) {
        return finding(
          'skip',
          ctx.mode === 'dry_run'
            ? 'No business account id is configured; the dry run uses the fake’s.'
            : 'No business account id is configured, so the template tools and myna://templates are unavailable.',
          'Set WHATSAPP_BUSINESS_ACCOUNT_ID to use the template tools.',
        );
      }
      if (!DIGITS.test(id)) {
        return finding(
          'fail',
          'The business account id is not digits only.',
          'WHATSAPP_BUSINESS_ACCOUNT_ID is the WhatsApp Business Account id from WhatsApp Manager.',
        );
      }
      if (id === ctx.settings.phoneNumberId) {
        return finding(
          'warn',
          'The business account id equals the phone-number id; they are different ids.',
          'Check that WHATSAPP_BUSINESS_ACCOUNT_ID and WHATSAPP_PHONE_NUMBER_ID were not swapped or copied twice.',
        );
      }
      return finding('pass', `The business account id ${id} is digits only.`);
    },
  },
  {
    id: 'phone_number',
    run: async (ctx, earlier) => {
      if (ctx.mode === 'live' && earlier.get('phone_number_id')?.status === 'fail') {
        return finding('skip', 'Not checked: the phone-number id is not valid.');
      }
      try {
        const info = await ctx.client.phoneNumber.get();
        const facts = [
          `verified name ${info.verified_name ?? 'unknown'}`,
          `number ${info.display_phone_number ?? 'unknown'}`,
          `quality ${info.quality_rating ?? 'unknown'}`,
          `messaging limit ${info.whatsapp_business_manager_messaging_limit ?? 'unknown'}`,
        ];
        return finding('pass', `The phone number answers: ${facts.join(', ')}.`);
      } catch (error) {
        return graphFailure(error, 'phone_number');
      }
    },
  },
  {
    id: 'templates',
    run: async (ctx, earlier) => {
      if (ctx.client.businessAccountId === undefined) {
        return finding('skip', 'Not checked: no business account id is configured.');
      }
      if (ctx.mode === 'live' && earlier.get('business_account_id')?.status === 'fail') {
        return finding('skip', 'Not checked: the business account id is not valid.');
      }
      try {
        for await (const _ of ctx.client.templates.list({ limit: 1, maxPages: 1 })) break;
        return finding('pass', 'The business account’s templates can be read.');
      } catch (error) {
        return graphFailure(error, 'templates');
      }
    },
  },
  {
    id: 'graph_api_version',
    run: async (ctx) => {
      const version = ctx.settings.graphApiVersion;
      if (ctx.mode === 'live' && version !== DEFAULT_GRAPH_API_VERSION) {
        return finding(
          'warn',
          `Graph API ${version}; Myna is tested with ${DEFAULT_GRAPH_API_VERSION}.`,
          'Unset MYNA_MCP_GRAPH_API_VERSION to use the version Myna is tested with.',
        );
      }
      return finding('info', `Graph API ${version}.`);
    },
  },
  {
    id: 'allow_list',
    run: async (ctx) => {
      const allowList = ctx.settings.allowList;
      if (allowList === undefined) {
        return ctx.mode === 'live'
          ? finding(
              'warn',
              'No allow list: the send tools may message any recipient.',
              'Set MYNA_MCP_ALLOWED_RECIPIENTS to the phone numbers and business-scoped user ids you test with.',
            )
          : finding('info', 'No allow list; in live mode every recipient would be allowed.');
      }
      const size = allowList.phones.length + allowList.userIds.length;
      return finding(
        'pass',
        `The send tools may message ${size} ${size === 1 ? 'recipient' : 'recipients'} on the allow list.`,
      );
    },
  },
  {
    id: 'app_secret',
    run: async (ctx) =>
      ctx.settings.appSecret === undefined
        ? finding(
            'warn',
            'No app secret: simulate_event, simulate_replay and simulate_loop cannot sign webhooks.',
            'Set MYNA_APP_SECRET to the secret your local endpoint verifies with.',
          )
        : finding('pass', 'An app secret is set for signing simulated webhooks.'),
  },
  {
    id: 'webhook_url',
    run: async (ctx) => {
      const url = ctx.settings.webhookUrl;
      if (url === undefined) {
        return finding(
          'skip',
          'No webhook URL: the simulate_* tools need a url argument.',
          'Set MYNA_MCP_WEBHOOK_URL to your local endpoint.',
        );
      }
      if (!isLoopbackUrl(url)) {
        return finding(
          'fail',
          'The webhook URL is not on this machine; simulated webhooks go to loopback only.',
        );
      }
      return probeWebhookUrl(url);
    },
  },
] satisfies DoctorCheckDefinition[]);

/** Run every check and build the report, without `mode`. */
export async function runDoctor(ctx: MynaContext): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
  const earlier = new Map<DoctorCheckId, DoctorFinding>();
  const checks: DoctorCheck[] = [];
  for (const check of DOCTOR_CHECKS) {
    let result: DoctorFinding;
    try {
      result = await check.run(ctx, earlier);
    } catch (error) {
      ctx.log.error(`doctor check ${check.id} failed: ${describe(error)}`);
      result = finding('fail', 'The check failed unexpectedly; see the server log.');
    }
    earlier.set(check.id, result);
    checks.push({ id: check.id, ...result });
  }
  return { ok: checks.every((check) => check.status !== 'fail'), checks };
}

function checkToken(ctx: MynaContext): DoctorFinding {
  const token = ctx.settings.accessToken;
  if (token === undefined || token === '') {
    return ctx.mode === 'dry_run'
      ? finding(
          'skip',
          'No access token is configured; the dry run does not use one.',
          'Live mode needs WHATSAPP_TOKEN.',
        )
      : finding('fail', 'No access token is configured.', 'Set WHATSAPP_TOKEN.');
  }
  if (/[\s"'`]/.test(token)) {
    return finding(
      'fail',
      'The token contains whitespace or quotes, which usually means a copy-paste error.',
      'Copy the token again, without quotes, spaces or a trailing newline.',
    );
  }
  if (DIGITS.test(token)) {
    return finding(
      'fail',
      'The token is all digits: that is an id, not an access token.',
      'WHATSAPP_TOKEN holds the access token; the ids go in WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_BUSINESS_ACCOUNT_ID.',
    );
  }
  if (!ACCESS_TOKEN_SHAPE.test(token)) {
    return finding(
      'warn',
      'The token is not shaped like a Meta access token.',
      'Meta access tokens start with EAA; a system-user token is recommended.',
    );
  }
  return finding(
    'pass',
    ctx.mode === 'live'
      ? 'The token is shaped like a Meta access token.'
      : 'The configured token is shaped like a Meta access token; the dry run does not send it anywhere.',
  );
}

function graphFailure(error: unknown, check: 'phone_number' | 'templates'): DoctorFinding {
  if (error instanceof MetaApiError) {
    const code = error.subcode === undefined ? `${error.code}` : `${error.code}/${error.subcode}`;
    return finding(
      'fail',
      `Meta answered with error ${code} (${error.category}): ${metaMessage(error)}`,
      graphHint(error, check),
    );
  }
  if (error instanceof NetworkError) {
    return finding(
      'fail',
      'The Graph API is unreachable.',
      'Check the network connection and any proxy between this machine and graph.facebook.com.',
    );
  }
  throw error;
}

function graphHint(error: MetaApiError, check: 'phone_number' | 'templates'): string {
  if (error.code === 190) {
    return 'The token is invalid or has expired. Create a new one; a system-user token does not expire the way a user token does.';
  }
  if (error.code === 100 && error.subcode === 33) {
    return check === 'phone_number'
      ? 'This token sees no phone number with this id. Often the business account id was pasted as the phone-number id: check WHATSAPP_PHONE_NUMBER_ID.'
      : 'This token sees no business account with this id: check WHATSAPP_BUSINESS_ACCOUNT_ID, and that the token has access to the account.';
  }
  if (error.code === 3 || error.code === 10 || error.code === 200) return PERMISSION_HINT;
  return hintForMetaError(error.code, error.subcode, error.category);
}

async function probeWebhookUrl(url: string): Promise<DoctorFinding> {
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return finding('pass', `The webhook endpoint answered with HTTP ${response.status}.`);
  } catch (error) {
    const refused = hasCode(error, 'ECONNREFUSED');
    return finding(
      'warn',
      refused
        ? 'Nothing is listening at the webhook URL.'
        : `The webhook URL did not answer within ${WEBHOOK_PROBE_TIMEOUT_MS / 1000} s.`,
      'Start your local endpoint, or check MYNA_MCP_WEBHOOK_URL.',
    );
  }
}

function hasCode(error: unknown, code: string): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ((current as { code?: unknown }).code === code) return true;
    if (current instanceof AggregateError && current.errors.some((inner) => hasCode(inner, code))) {
      return true;
    }
  }
  return false;
}

/** The output of `doctor`, without `mode`. */
export const DoctorOutputSchema = z.object({
  ok: z.boolean().describe('False exactly when a check failed.'),
  checks: z
    .array(
      z.object({
        id: z.string().describe('The check, e.g. token or phone_number.'),
        status: z
          .enum(['pass', 'warn', 'fail', 'skip', 'info'])
          .describe('Only fail makes the report not ok.'),
        message: z.string().describe('What the check found.'),
        hint: z.string().optional().describe('What to do about it.'),
      }),
    )
    .describe('Every check, in a fixed order.'),
});

/**
 * `doctor`: check the configuration without sending anything. It makes GET
 * requests only, and reports no part of any secret.
 */
export const doctorTool = defineTool({
  name: 'doctor',
  toolset: 'always',
  title: 'Check the configuration',
  description:
    'Check the server’s configuration and its access to the phone number, the templates and the local webhook endpoint, without sending anything. Call this first, and again after any auth or id error.',
  input: z.strictObject({}),
  output: DoctorOutputSchema,
  hints: 'read',
  sends: false,
  run: async (_input, ctx) => {
    const report = await runDoctor(ctx);
    const count = (status: DoctorCheckStatus) =>
      report.checks.filter((check) => check.status === status).length;
    const failed = report.checks
      .filter((check) => check.status === 'fail')
      .map((check) => check.id);
    const summary = report.ok
      ? `Configuration ok: ${count('pass')} passed, ${count('warn')} warnings, ${count('skip')} skipped.`
      : `Configuration has problems: ${failed.join(', ')} failed; ${count('warn')} warnings. See the hints.`;
    return { structured: report, summary };
  },
});
