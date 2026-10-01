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

/**
 * Notes per code, keyed by the code (`'131030'`) or by the code and subcode
 * (`'100/33'`). A key with a subcode wins over the bare code.
 */
export const ERROR_NOTES: ReadonlyMap<string, ErrorNote> = new Map<string, ErrorNote>([]);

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
