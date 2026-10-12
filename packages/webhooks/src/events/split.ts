import {
  AccountUpdateSchema,
  BusinessUsernameUpdateSchema,
  type InboundContact,
  InboundContactSchema,
  InboundMessageSchema,
  MessageStatusSchema,
  PhoneNumberNameUpdateSchema,
  PhoneNumberQualityUpdateSchema,
  TemplateCategoryUpdateSchema,
  TemplateQualityUpdateSchema,
  TemplateStatusUpdateSchema,
  UserPreferencesUpdateSchema,
  type ValidationIssue,
  WebhookErrorSchema,
  WebhookMetadataSchema,
} from '@mynakit/cloud-api';
import type { ChangeContext } from './base.js';
import {
  accountUpdateEvent,
  phoneNumberNameEvent,
  phoneNumberQualityEvent,
  phoneNumberUsernameEvent,
  platformErrorEvent,
  templateCategoryEvent,
  templateQualityEvent,
  templateStatusEvent,
  unknownChangeEvent,
  userPreferenceEvent,
} from './fields.js';
import { messageEvent } from './messages.js';
import { statusEvent } from './statuses.js';
import type { WebhookEvent, WebhookEventsResult } from './types.js';

type Path = ReadonlyArray<PropertyKey>;

/** What a schema's `safeParse` gives back, as far as splitting needs it. */
type Parsed<T> =
  | { success: true; data: T }
  | {
      success: false;
      error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
    };

/** Anything with a `safeParse`: the exported cloud-api schemas. */
interface Schema<T> {
  safeParse(value: unknown): Parsed<T>;
}

const PreferenceSchema = UserPreferencesUpdateSchema.shape.user_preferences.element;

/** The typed fields other than `messages` and `user_preferences`: one event per change. */
const SINGLE_EVENT_FIELDS: Readonly<
  Record<string, (value: unknown, change: ChangeContext, at: Path, out: Output) => void>
> = {
  message_template_status_update: single(TemplateStatusUpdateSchema, templateStatusEvent),
  message_template_quality_update: single(TemplateQualityUpdateSchema, templateQualityEvent),
  template_category_update: single(TemplateCategoryUpdateSchema, templateCategoryEvent),
  account_update: single(AccountUpdateSchema, accountUpdateEvent),
  phone_number_quality_update: single(PhoneNumberQualityUpdateSchema, phoneNumberQualityEvent),
  phone_number_name_update: single(PhoneNumberNameUpdateSchema, phoneNumberNameEvent),
  business_username_updates: single(BusinessUsernameUpdateSchema, phoneNumberUsernameEvent),
};

/** Where events and issues are collected while a payload is split. */
interface Output {
  readonly events: WebhookEvent[];
  readonly issues: ValidationIssue[];
}

/**
 * Split a webhook body into typed events, in document order: entries, then their
 * changes; inside a `messages` change, its messages, then its statuses, then its
 * errors, each in array order. Each item is checked with its `@mynakit/cloud-api`
 * schema. An item that fails produces no event and one issue, whose path starts
 * at the payload's root (e.g. `['entry', 0, 'changes', 0, 'value', 'messages',
 * 1, 'id']`); the rest of the payload still produces its events.
 *
 * It never throws: anything that is not a webhook body gives no events and an
 * issue. It does not check signatures or deduplicate; `WebhookRouter` does both.
 *
 * @param payload A parsed webhook body, as `JSON.parse` returns it.
 */
export function toWebhookEvents(payload: unknown): WebhookEventsResult {
  const out: Output = { events: [], issues: [] };
  if (!isRecord(payload)) {
    report(out, [], 'expected the webhook body to be a JSON object');
    return out;
  }
  if (typeof payload.object !== 'string') report(out, ['object'], 'expected a string');
  if (!Array.isArray(payload.entry)) {
    report(out, ['entry'], 'expected an array of entries');
    return out;
  }
  for (const [e, entry] of (payload.entry as ReadonlyArray<unknown>).entries()) {
    const at: Path = ['entry', e];
    if (!isRecord(entry)) {
      report(out, at, 'expected an entry object');
    } else if (typeof entry.id !== 'string') {
      report(out, [...at, 'id'], 'expected a string');
    } else if (entry.time !== undefined && typeof entry.time !== 'number') {
      report(out, [...at, 'time'], 'expected a number of Unix seconds');
    } else if (!Array.isArray(entry.changes)) {
      report(out, [...at, 'changes'], 'expected an array of changes');
    } else {
      const time = entry.time as number | undefined;
      for (const [c, change] of (entry.changes as ReadonlyArray<unknown>).entries()) {
        splitChange(change, entry.id, time, [...at, 'changes', c], out);
      }
    }
  }
  return out;
}

function splitChange(
  change: unknown,
  wabaId: string,
  time: number | undefined,
  at: Path,
  out: Output,
): void {
  if (!isRecord(change)) {
    report(out, at, 'expected a change object');
    return;
  }
  const { field, value } = change;
  if (typeof field !== 'string') {
    report(out, [...at, 'field'], 'expected a string');
    return;
  }
  if (!('value' in change)) {
    report(out, [...at, 'value'], 'expected a value');
    return;
  }
  const context: ChangeContext = {
    field,
    wabaId,
    time,
    phoneNumberId: undefined,
    displayPhoneNumber: undefined,
    contacts: [],
  };
  const valueAt = [...at, 'value'];
  const splitSingle = Object.hasOwn(SINGLE_EVENT_FIELDS, field)
    ? SINGLE_EVENT_FIELDS[field]
    : undefined;

  if (field === 'messages') splitMessages(value, context, valueAt, out);
  else if (field === 'user_preferences') splitPreferences(value, context, valueAt, out);
  else if (splitSingle !== undefined) splitSingle(value, context, valueAt, out);
  else build(out, valueAt, () => unknownChangeEvent(value, context));
}

function splitMessages(value: unknown, context: ChangeContext, at: Path, out: Output): void {
  if (!isRecord(value)) {
    report(out, at, 'expected an object');
    return;
  }
  const change = {
    ...context,
    ...metadataOf(value, at, out),
    contacts: contactsOf(value, at, out),
  };

  const { messages, statuses, errors } = value;
  if (messages === undefined && statuses === undefined && errors === undefined) {
    build(out, at, () => unknownChangeEvent(value, change));
    return;
  }
  each(out, messages, [...at, 'messages'], InboundMessageSchema, (message) =>
    messageEvent(message, change),
  );
  each(out, statuses, [...at, 'statuses'], MessageStatusSchema, (status) =>
    statusEvent(status, change),
  );
  each(out, errors, [...at, 'errors'], WebhookErrorSchema, (error) =>
    platformErrorEvent(error, change),
  );
}

function splitPreferences(value: unknown, context: ChangeContext, at: Path, out: Output): void {
  if (!isRecord(value)) {
    report(out, at, 'expected an object');
    return;
  }
  const change = {
    ...context,
    ...metadataOf(value, at, out),
    contacts: contactsOf(value, at, out),
  };
  if (value.user_preferences === undefined) {
    report(out, [...at, 'user_preferences'], 'expected an array');
    return;
  }
  each(out, value.user_preferences, [...at, 'user_preferences'], PreferenceSchema, (item) =>
    userPreferenceEvent(item, change),
  );
}

/** The phone number of a change that carries `metadata`; an invalid one is reported and ignored. */
function metadataOf(
  value: Readonly<Record<string, unknown>>,
  at: Path,
  out: Output,
): Partial<Pick<ChangeContext, 'phoneNumberId' | 'displayPhoneNumber'>> {
  if (value.metadata === undefined) return {};
  const parsed = WebhookMetadataSchema.safeParse(value.metadata);
  if (!parsed.success) {
    reportParse(out, [...at, 'metadata'], parsed);
    return {};
  }
  return {
    phoneNumberId: parsed.data.phone_number_id,
    displayPhoneNumber: parsed.data.display_phone_number,
  };
}

/** The valid entries of `value.contacts`; each invalid one is reported. */
function contactsOf(
  value: Readonly<Record<string, unknown>>,
  at: Path,
  out: Output,
): InboundContact[] {
  const contacts: InboundContact[] = [];
  each(out, value.contacts, [...at, 'contacts'], InboundContactSchema, (contact) => {
    contacts.push(contact);
    return undefined;
  });
  return contacts;
}

/**
 * Parse every item of an optional array with `schema` and turn each valid one
 * into an event. A missing array is fine; anything else that is not an array is
 * one issue.
 */
function each<T>(
  out: Output,
  items: unknown,
  at: Path,
  schema: Schema<T>,
  toEvent: (item: T) => WebhookEvent | undefined,
): void {
  if (items === undefined) return;
  if (!Array.isArray(items)) {
    report(out, at, 'expected an array');
    return;
  }
  for (const [index, item] of (items as ReadonlyArray<unknown>).entries()) {
    const parsed = schema.safeParse(item);
    if (parsed.success) build(out, [...at, index], () => toEvent(parsed.data));
    else reportParse(out, [...at, index], parsed);
  }
}

/** A splitter for a field whose whole value is one event. */
function single<T>(schema: Schema<T>, toEvent: (update: T, change: ChangeContext) => WebhookEvent) {
  return (value: unknown, change: ChangeContext, at: Path, out: Output): void => {
    const parsed = schema.safeParse(value);
    if (parsed.success) build(out, at, () => toEvent(parsed.data, change));
    else reportParse(out, at, parsed);
  };
}

/** Add the event a builder makes; a builder that throws becomes an issue, so splitting never throws. */
function build(out: Output, at: Path, make: () => WebhookEvent | undefined): void {
  try {
    const event = make();
    if (event !== undefined) out.events.push(event);
  } catch (error) {
    report(out, at, `could not build the event: ${error instanceof Error ? error.message : error}`);
  }
}

/** One issue for an item that failed its schema: the first problem, and how many more there were. */
function reportParse(out: Output, at: Path, parsed: Parsed<unknown> & { success: false }): void {
  const [first, ...rest] = parsed.error.issues;
  const more = rest.length === 0 ? '' : ` (and ${rest.length} more in this item)`;
  report(out, [...at, ...(first?.path ?? [])], `${first?.message ?? 'invalid'}${more}`);
}

function report(out: Output, path: Path, message: string): void {
  out.issues.push({ path: [...path], message });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
