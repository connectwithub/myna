import type { ErrorCategory } from '@mynakit/cloud-api';

/**
 * What a Meta error code means for someone working with a development number,
 * and what to check next. Written from Meta's public error-code reference.
 */
export interface ErrorNote {
  /** A short name for the error, e.g. `Recipient not in the test number's allow list`. */
  readonly title: string;
  /** What Meta is saying, in one or two sentences. */
  readonly meaning: string;
  /** What to check next, naming a tool where one helps. Tool results and prompts call this the hint. */
  readonly hint: string;
}

/** What a whole error category means and what to do about it. */
export interface CategoryGuidance {
  /** The category, as `classifyMetaError` names it. */
  readonly category: ErrorCategory;
  /** Whether errors of the category are worth retrying later, as a rule. */
  readonly retryable: boolean;
  /** What the category means. */
  readonly meaning: string;
  /** What to do about an error in it. */
  readonly whatToDo: string;
}

/** Guidance for each of the six categories, in the order cloud-api documents them. */
export const CATEGORY_GUIDANCE: Readonly<Record<ErrorCategory, CategoryGuidance>> = Object.freeze({
  auth: Object.freeze({
    category: 'auth',
    retryable: false,
    meaning: 'The token is invalid or expired, or it lacks a permission the call needs.',
    whatToDo:
      'Fix the configuration and do not retry: check WHATSAPP_TOKEN and its permissions, then run doctor.',
  }),
  rate_limit: Object.freeze({
    category: 'rate_limit',
    retryable: true,
    meaning: 'Too much traffic for the app, the account, the number or one recipient.',
    whatToDo:
      'Wait before trying again (retryAfterMs, when present, says how long); some limits last hours.',
  }),
  template: Object.freeze({
    category: 'template',
    retryable: false,
    meaning:
      'The template is missing in this language, paused or disabled, or the parameters do not fit it.',
    whatToDo:
      'Check the name, language and parameters with list_templates and get_template before sending again.',
  }),
  recipient: Object.freeze({
    category: 'recipient',
    retryable: false,
    meaning:
      'This recipient cannot get this message now: the 24-hour window is closed, the number is not on WhatsApp, or the user opted out.',
    whatToDo:
      'Do not retry the same message: send an approved template instead, or check the number and its consent.',
  }),
  transient: Object.freeze({
    category: 'transient',
    retryable: true,
    meaning: 'Trouble on Meta’s side that usually clears by itself.',
    whatToDo: 'Try again after a short wait.',
  }),
  permanent: Object.freeze({
    category: 'permanent',
    retryable: false,
    meaning: 'The request itself is invalid, or the account cannot send. Retrying will not help.',
    whatToDo:
      'Read the message and details, fix the input or the account, and run doctor if the ids may be wrong.',
  }),
});

const note = (title: string, meaning: string, hint: string): ErrorNote =>
  Object.freeze({ title, meaning, hint });

const TOKEN_PERMISSIONS =
  'whatsapp_business_messaging and whatsapp_business_management, with access to this number and its business account';

/**
 * Notes per code, keyed by the code (`'131030'`) or by the code and subcode
 * (`'100/33'`). A key with a subcode wins over the bare code. Every code in
 * cloud-api's `META_ERROR_CODES` has a note, written from Meta's public
 * error-code reference; hints name the tool to call next where one helps.
 */
export const ERROR_NOTES: ReadonlyMap<string, ErrorNote> = new Map<string, ErrorNote>([
  [
    '0',
    note(
      'Authentication failed',
      'Meta could not authenticate the token: it has expired or was revoked, for example after a password change or the removal of the user who created it.',
      'Do not retry. Create a new token (a system-user token does not expire), set WHATSAPP_TOKEN, restart the server and run doctor.',
    ),
  ],
  [
    '1',
    note(
      'Unknown API error',
      'Meta reported an error it does not explain: a fault on its side, or a request it could not process.',
      'Try again after a short wait. If it keeps happening, check the input against the tool’s description and Meta’s platform status.',
    ),
  ],
  [
    '2',
    note(
      'Service temporarily unavailable',
      'The Graph API is down or overloaded for a moment.',
      'Wait a few seconds and try again; if it lasts, check Meta’s platform status.',
    ),
  ],
  [
    '3',
    note(
      'Missing capability',
      'The app lacks the capability or permission this call needs.',
      `Give the app and its token ${TOKEN_PERMISSIONS}, then run doctor.`,
    ),
  ],
  [
    '4',
    note(
      'App call limit reached',
      'The app has made too many Graph API calls in the current window.',
      'Slow down: wait before the next call (retryAfterMs, when present, says how long), and avoid repeating reads such as list_templates in a loop.',
    ),
  ],
  [
    '10',
    note(
      'Permission denied',
      'The token lacks a permission for this call, or the permission was removed.',
      `Check that the token has ${TOKEN_PERMISSIONS}; run doctor once it is fixed.`,
    ),
  ],
  [
    '33',
    note(
      'Object does not exist',
      'The id in the request names nothing this token can reach. For a phone-number id, the number may have been deleted.',
      'Run doctor and get_phone_number to check WHATSAPP_PHONE_NUMBER_ID, and that the token belongs to the business that owns the number.',
    ),
  ],
  [
    '100',
    note(
      'Invalid parameter',
      'Meta rejected a parameter: misspelt, unsupported, or a value it does not accept. Creating a template whose name already exists in that language also gives this code.',
      'Read details, which name the field at fault. For create_template, look the name up with list_templates and change an existing template with edit_template instead of creating it again.',
    ),
  ],
  [
    '100/33',
    note(
      'No such object for this token',
      'The id in the request does not exist, the token cannot see it, or the call does not apply to that kind of object. Most often a business account id was used where the phone-number id belongs.',
      'Run doctor: WHATSAPP_PHONE_NUMBER_ID must be the phone-number id (not the business account id), WHATSAPP_BUSINESS_ACCOUNT_ID the business account id, and the token must have access to both.',
    ),
  ],
  [
    '190',
    note(
      'Access token invalid or expired',
      'The token has expired or was invalidated: user tokens run out, and a password change or a removed admin invalidates them.',
      'The token is invalid or expired: create a new one (a system-user token does not expire), set WHATSAPP_TOKEN, restart the server and run doctor.',
    ),
  ],
  [
    '368',
    note(
      'Temporarily blocked for policy violations',
      'Meta has blocked this account or number for a while after policy violations.',
      'Do not retry. Read the policy notices in WhatsApp Manager; sending works again when Meta lifts the block.',
    ),
  ],
  [
    '80007',
    note(
      'Business account rate limit',
      'The WhatsApp Business Account has reached its rate limit for this kind of call.',
      'Wait a few minutes and try again (retryAfterMs, when present, says how long); this limit usually clears quickly.',
    ),
  ],
  [
    '130429',
    note(
      'Throughput limit reached',
      'The phone number is sending faster than its messages-per-second limit allows.',
      'Slow down: wait (retryAfterMs, when present, says how long), then send again, spreading sends out instead of sending in bursts.',
    ),
  ],
  [
    '130472',
    note(
      'Recipient in a Meta experiment',
      'Meta did not send this marketing message because the user is part of an experiment group.',
      'Nothing to fix: do not retry this message to this user. Other recipients are not affected.',
    ),
  ],
  [
    '130497',
    note(
      'Country restricted',
      'The business account cannot message users in this recipient’s country.',
      'Do not retry; check the business account’s restrictions in WhatsApp Manager.',
    ),
  ],
  [
    '131000',
    note(
      'Something went wrong',
      'The message failed for an unknown reason on Meta’s side.',
      'Try again after a short wait; if it keeps happening, call get_phone_number and doctor to check the number.',
    ),
  ],
  [
    '131005',
    note(
      'Access denied',
      'Permission for this call was not granted, or was removed.',
      `Check that the token has ${TOKEN_PERMISSIONS}, then run doctor.`,
    ),
  ],
  [
    '131008',
    note(
      'Required parameter missing',
      'The request lacks a parameter Meta requires.',
      'Read details for the missing field and add it; the tool’s input description lists what each message type needs.',
    ),
  ],
  [
    '131009',
    note(
      'Parameter value not valid',
      'A parameter holds a value Meta does not accept, such as a malformed phone number or a media id that does not belong to this number.',
      'Read details for the field at fault. Give to as the full international number (or recipient as the whole business-scoped user id), and check a media id with get_media.',
    ),
  ],
  [
    '131016',
    note(
      'Service overloaded',
      'A Meta service is temporarily overloaded or unavailable.',
      'Wait a little and try again, and slow down if you send in bursts: the service is overloaded.',
    ),
  ],
  [
    '131021',
    note(
      'Recipient is the sender',
      'The message is addressed to the business number itself.',
      'Send to another number; get_phone_number shows this server’s own number.',
    ),
  ],
  [
    '131026',
    note(
      'Message undeliverable',
      'WhatsApp could not deliver the message: the number is not on WhatsApp, the user has not accepted the latest terms or uses an old app version, or the user blocked the business.',
      'Do not resend the same message. Check that to (the full international number) or recipient (the whole user id Meta sent) names a WhatsApp user, and ask them to update WhatsApp if they should be reachable.',
    ),
  ],
  [
    '131030',
    note(
      'Recipient not in the test number’s allow list',
      'This is a test number, which can message only the recipients on its allow list in the Meta app dashboard (up to five), and it refuses every send by recipient, a business-scoped user id.',
      'Add the recipient to the test number’s allow list in the app dashboard (WhatsApp, API Setup), or send to a number already on it with to. MYNA_MCP_ALLOWED_RECIPIENTS is a separate, local list.',
    ),
  ],
  [
    '131031',
    note(
      'Business account locked',
      'Meta has locked the business account, for example after a policy violation or a failed verification.',
      'Do not retry; WhatsApp Manager shows the reason and what Meta asks for.',
    ),
  ],
  [
    '131037',
    note(
      'Display name not approved',
      'The number’s display name must be approved before the number can send.',
      'Check the display name’s review in WhatsApp Manager; get_phone_number shows the verified name. Sending works once Meta approves it.',
    ),
  ],
  [
    '131042',
    note(
      'Payment or eligibility problem',
      'The business account has a billing problem: no valid payment method or credit line, a failed payment, or a spending limit reached.',
      'Do not retry; add or fix the business account’s payment method in WhatsApp Manager.',
    ),
  ],
  [
    '131045',
    note(
      'Phone number registration problem',
      'The number is not correctly registered with the Cloud API, or its certificate is wrong.',
      'Check the number’s registration in WhatsApp Manager (this server does not register numbers); get_phone_number shows its details.',
    ),
  ],
  [
    '131047',
    note(
      'Outside the 24-hour window',
      'More than 24 hours have passed since the user last messaged this number, so free-form messages are not allowed.',
      'Send an approved template with send_template instead (list_templates shows them); the user’s next reply opens a new 24-hour window for free-form messages.',
    ),
  ],
  [
    '131048',
    note(
      'Spam rate limit',
      'Meta restricted how many messages this number can send because of quality signals such as blocks and reports.',
      'Stop sending for now: retrying lowers the quality rating further. Check the rating with get_phone_number, and message only users who expect it.',
    ),
  ],
  [
    '131049',
    note(
      'Withheld to protect engagement',
      'Meta chose not to deliver this marketing message, under its per-user limit on marketing messages.',
      'Do not retry soon: wait about a day before sending this user another marketing template, or send a utility template if the message is transactional.',
    ),
  ],
  [
    '131050',
    note(
      'User stopped marketing messages',
      'The user has opted out of marketing messages from this business.',
      'Do not retry: respect the opt-out. Utility and service messages can still reach the user.',
    ),
  ],
  [
    '131051',
    note(
      'Unsupported message type',
      'The message type is not supported, or not for this recipient.',
      'Send another message type, such as send_text or send_template.',
    ),
  ],
  [
    '131052',
    note(
      'Media download error',
      'Meta could not download the media the user sent.',
      'Ask the user to send the file again; the media id of that inbound message cannot be fetched.',
    ),
  ],
  [
    '131053',
    note(
      'Media upload error',
      'Meta could not use the media in the message: a link that is not public https, a media id that expired or belongs to another number, or a file whose type or size Meta refuses.',
      'Upload the file with upload_media and send its mediaId, or use a public https link; check its type and size against myna://limits.',
    ),
  ],
  [
    '131056',
    note(
      'Pair rate limit',
      'Too many messages to the same recipient in a short time.',
      'Wait before messaging this recipient again: Meta suggests 4^n seconds, where n counts the earlier 131056 errors for this user from 0. Other recipients are not affected.',
    ),
  ],
  [
    '131057',
    note(
      'Account in maintenance mode',
      'The business account is in maintenance mode, for example during a throughput upgrade.',
      'Wait a few minutes and try again.',
    ),
  ],
  [
    '131062',
    note(
      'Authentication template sent to a business-scoped user id',
      'Meta does not send one-tap, zero-tap or copy-code authentication templates to a business-scoped user id (BSUID); they need the user’s phone number.',
      'Do not retry unchanged: send the authentication template to the user’s phone number with send_template. If only the BSUID is known, the user has to share their phone number with the business first.',
    ),
  ],
  [
    '132000',
    note(
      'Wrong number of template parameters',
      'The number of parameters sent does not match the number of variables in the template.',
      'Call get_template (or list_templates with includeComponents) and send exactly one value per variable, for every component that has variables.',
    ),
  ],
  [
    '132001',
    note(
      'Template does not exist',
      'No approved template has this name in this language.',
      'Check the name and language with list_templates: the language code must match exactly (en_US is not en), and the template must be APPROVED.',
    ),
  ],
  [
    '132005',
    note(
      'Template text too long',
      'With its parameters filled in, the template’s text is longer than Meta allows.',
      'Shorten the parameter values; get_template shows the text they go into.',
    ),
  ],
  [
    '132007',
    note(
      'Template format policy violated',
      'The template, filled in with the parameters, breaks a WhatsApp policy on its characters or formatting.',
      'Check the parameter values (no newlines, tabs or long runs of spaces) and the template’s content, which get_template shows, against Meta’s template guidelines.',
    ),
  ],
  [
    '132012',
    note(
      'Parameter format mismatch',
      'A parameter has the wrong type or format for its variable, such as positional values for a template with named variables, or text for a media header.',
      'Call get_template: give body as a list for a POSITIONAL template and as a record for a NAMED one, and match each header and button parameter to its type.',
    ),
  ],
  [
    '132015',
    note(
      'Template paused',
      'Meta paused the template for low quality, after users blocked or reported it.',
      'Stop sending it. Check its status with get_template, then change the content with edit_template or use another template.',
    ),
  ],
  [
    '132016',
    note(
      'Template disabled',
      'Meta disabled the template after it was paused for low quality several times.',
      'It cannot be sent again: create a template with new content (create_template) after reviewing why users reported it.',
    ),
  ],
  [
    '132068',
    note(
      'Flow blocked',
      'The flow in this template is blocked.',
      'Fix the flow in WhatsApp Manager, or send a template without it.',
    ),
  ],
  [
    '132069',
    note(
      'Flow throttled',
      'The flow in this template is throttled: only a limited number of messages with it can be sent for now.',
      'Try again later, or send a template without the flow.',
    ),
  ],
  [
    '133004',
    note(
      'Server temporarily unavailable',
      'A Meta server is temporarily unavailable.',
      'Wait a minute and try again; if it lasts, check Meta’s platform status.',
    ),
  ],
  [
    '133010',
    note(
      'Phone number not registered',
      'The number is not registered with the Cloud API.',
      'Register the number in WhatsApp Manager (this server does not register numbers), then run doctor.',
    ),
  ],
  [
    '133016',
    note(
      'Registration rate limit',
      'Too many register or deregister attempts for this number in a short time.',
      'Wait before trying again: this limit lasts hours, and more attempts extend it.',
    ),
  ],
]);

/**
 * The note for a Meta error: the one for its code and subcode when there is
 * one, otherwise the one for its code.
 */
export function findErrorNote(code: number, subcode?: number | undefined): ErrorNote | undefined {
  if (subcode !== undefined) {
    const specific = ERROR_NOTES.get(`${code}/${subcode}`);
    if (specific !== undefined) return specific;
  }
  return ERROR_NOTES.get(String(code));
}

/**
 * The advice for a Meta error: its note's hint when Myna has one, otherwise the
 * guidance for its category.
 */
export function hintForMetaError(
  code: number,
  subcode: number | undefined,
  category: ErrorCategory,
): string {
  return findErrorNote(code, subcode)?.hint ?? CATEGORY_GUIDANCE[category].whatToDo;
}
