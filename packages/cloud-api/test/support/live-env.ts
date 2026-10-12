/**
 * Settings for tests that talk to the real Graph API. They run only through
 * `pnpm test:live` with these variables set for your own Meta test app (never
 * commit them):
 *
 *   MYNA_LIVE_ACCESS_TOKEN          token for your own Meta test app
 *   MYNA_LIVE_PHONE_NUMBER_ID       your test number's phone-number id
 *   MYNA_LIVE_TO                    a recipient on the test number's allowed list who
 *                                   has messaged the test number in the last 24 hours
 *   MYNA_LIVE_BUSINESS_ACCOUNT_ID   your WhatsApp Business Account id (template tests)
 *   MYNA_LIVE_UNLISTED_TO           a number that is not on the allowed list, to record
 *                                   the allow-list error (optional)
 *   MYNA_LIVE_TO_USER_ID            the business-scoped user id of that same recipient,
 *                                   copied from a webhook, to send to `recipient`
 *                                   (optional)
 *   MYNA_LIVE_TEMPLATE_NAME         an approved template to send (default `hello_world`)
 *   MYNA_LIVE_TEMPLATE_LANGUAGE     its language code (default `en_US`)
 *   MYNA_RECORD=1                   also write scrubbed responses to test/fixtures/
 *   MYNA_RECORD_TEMPLATES=1         also create and delete a template while recording
 */
export interface LiveEnv {
  /** `MYNA_LIVE=1` and the token, phone-number id and recipient are all set. */
  enabled: boolean;
  /** `enabled` and `MYNA_RECORD=1`: write scrubbed fixtures. */
  record: boolean;
  /** `record`, `MYNA_RECORD_TEMPLATES=1` and a business account id: create and delete a template. */
  recordTemplates: boolean;
  /** Empty when not enabled. */
  accessToken: string;
  /** Empty when not enabled. */
  phoneNumberId: string;
  /** Empty when not enabled. */
  to: string;
  businessAccountId: string | undefined;
  /** A recipient outside the allowed list, for the allow-list error. `undefined` when not enabled. */
  unlistedTo: string | undefined;
  /** The recipient's business-scoped user id, for the send to `recipient`. `undefined` when not enabled. */
  toUserId: string | undefined;
  /** An approved template the template send uses. Not a secret. */
  templateName: string;
  /** The language of `templateName`. Not a secret. */
  templateLanguage: string;
}

/**
 * `MYNA_LIVE_*` variables that hold no private value, so the fixture guard does
 * not look for them in recorded responses. A template name such as `hello_world`
 * appears in fixtures legitimately.
 */
export const PUBLIC_LIVE_VARIABLES: ReadonlyArray<string> = [
  'MYNA_LIVE_TEMPLATE_NAME',
  'MYNA_LIVE_TEMPLATE_LANGUAGE',
];

/** Read the live-test variables. Pass an object instead of `process.env` to test it. */
export function readLiveEnv(env: NodeJS.ProcessEnv = process.env): LiveEnv {
  const accessToken = env.MYNA_LIVE_ACCESS_TOKEN ?? '';
  const phoneNumberId = env.MYNA_LIVE_PHONE_NUMBER_ID ?? '';
  const to = env.MYNA_LIVE_TO ?? '';
  const businessAccountId = env.MYNA_LIVE_BUSINESS_ACCOUNT_ID || undefined;
  const unlistedTo = env.MYNA_LIVE_UNLISTED_TO || undefined;
  const toUserId = env.MYNA_LIVE_TO_USER_ID || undefined;

  const enabled = env.MYNA_LIVE === '1' && accessToken !== '' && phoneNumberId !== '' && to !== '';
  const record = enabled && env.MYNA_RECORD === '1';
  const recordTemplates =
    record && env.MYNA_RECORD_TEMPLATES === '1' && businessAccountId !== undefined;

  return {
    enabled,
    record,
    recordTemplates,
    accessToken: enabled ? accessToken : '',
    phoneNumberId: enabled ? phoneNumberId : '',
    to: enabled ? to : '',
    businessAccountId: enabled ? businessAccountId : undefined,
    unlistedTo: enabled ? unlistedTo : undefined,
    toUserId: enabled ? toUserId : undefined,
    templateName: env.MYNA_LIVE_TEMPLATE_NAME || 'hello_world',
    templateLanguage: env.MYNA_LIVE_TEMPLATE_LANGUAGE || 'en_US',
  };
}
