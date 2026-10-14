import type { CloudApiClientOptions } from '@mynakit/cloud-api';
import {
  type FakeGraphApi,
  type FakeStoredTemplate,
  startFakeGraphApi,
} from '@mynakit/cloud-api/testing';
import { MYNA_MCP_DEFAULTS } from './defaults.js';

/**
 * The templates the dry run's business account starts with, all `en_US` and
 * `APPROVED`. `hello_world` shares its name with the sample template Meta gives
 * test numbers, so the same `send_template` call works in both modes.
 * `login_code` is an authentication template with a copy-code button: the fake,
 * like Meta, refuses to send it by `recipient` (error 131062), so it shows what
 * a send to a business-scoped user id cannot do.
 */
export const DRY_RUN_TEMPLATES: ReadonlyArray<FakeStoredTemplate> = Object.freeze([
  {
    id: '400000000000101',
    name: 'hello_world',
    language: 'en_US',
    status: 'APPROVED',
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: 'Hello from Myna. This message comes from a development number.' },
    ],
  },
  {
    id: '400000000000102',
    name: 'order_update',
    language: 'en_US',
    status: 'APPROVED',
    category: 'UTILITY',
    parameter_format: 'POSITIONAL',
    components: [
      {
        type: 'BODY',
        text: 'Hi {{1}}, your order {{2}} is on its way.',
        example: { body_text: [['Asha', 'A-1042']] },
      },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Track my order' }] },
    ],
  },
  {
    id: '400000000000103',
    name: 'seasonal_offer',
    language: 'en_US',
    status: 'APPROVED',
    category: 'MARKETING',
    parameter_format: 'NAMED',
    components: [
      {
        type: 'BODY',
        text: 'Hi {{first_name}}, this season’s offer is open until Sunday.',
        example: { body_text_named_params: [{ param_name: 'first_name', example: 'Asha' }] },
      },
      {
        type: 'BUTTONS',
        buttons: [
          {
            type: 'URL',
            text: 'See the offer',
            url: 'https://example.com/offers/{{1}}',
            example: ['https://example.com/offers/autumn'],
          },
        ],
      },
    ],
  },
  {
    id: '400000000000104',
    name: 'login_code',
    language: 'en_US',
    status: 'APPROVED',
    category: 'AUTHENTICATION',
    parameter_format: 'POSITIONAL',
    components: [
      { type: 'BODY', text: '{{1}} is your verification code.', add_security_recommendation: true },
      { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copy code' }] },
    ],
  },
]);

/** The dry run's fake Graph API, and the client options that point at it. */
export interface DryRun {
  /** The fake: on 127.0.0.1, strict about templates, seeded with {@link DRY_RUN_TEMPLATES}. */
  readonly graph: FakeGraphApi;
  /** Options for a `CloudApiClient` that talks to the fake with the fake's own token and ids. */
  readonly clientOptions: CloudApiClientOptions;
}

/**
 * Start the in-process fake Graph API of the dry run. The client options use
 * the fake's token, ids and base URL, so the configured token goes nowhere and
 * no request leaves 127.0.0.1.
 *
 * @param options.apiVersion The Graph API version in request paths.
 * @param options.fetch A `fetch` for the client, e.g. a test's wrapper. Default: the global one.
 */
export async function startDryRun(
  options: { apiVersion?: string | undefined; fetch?: typeof fetch | undefined } = {},
): Promise<DryRun> {
  const graph = await startFakeGraphApi({
    strictTemplates: true,
    templates: DRY_RUN_TEMPLATES.map((template) => structuredClone(template)),
  });
  return {
    graph,
    clientOptions: {
      accessToken: graph.accessToken,
      phoneNumberId: graph.phoneNumberId,
      businessAccountId: graph.businessAccountId,
      baseUrl: graph.baseUrl,
      ...(options.apiVersion === undefined ? {} : { apiVersion: options.apiVersion }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      timeoutMs: MYNA_MCP_DEFAULTS.graphTimeoutMs,
      retry: { ...MYNA_MCP_DEFAULTS.graphRetry },
    },
  };
}
