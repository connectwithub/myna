import type { Conversation, Pricing, Referral, WebhookPayload } from '@mynakit/cloud-api';
import type { AcceptedMessage } from '@mynakit/cloud-api/testing';
import type { WebhookEventName } from '../events/types.js';
import type { WebhookRouter } from '../router/router.js';

/** Options of `WebhookSimulator`. Every field but `appSecret` has a default in `SIMULATOR_DEFAULTS`. */
export interface SimulatorOptions {
  /** The app secret payloads are signed with: the one the router under test is given. */
  appSecret: string;
  /** The business phone-number id in `metadata`. Default: the fake Graph API's. */
  phoneNumberId?: string | undefined;
  /** The business account id in `entry.id`. Default: the fake Graph API's. */
  businessAccountId?: string | undefined;
  /** The business number in `metadata`, digits only as webhooks carry it. */
  displayPhoneNumber?: string | undefined;
  /** The default sender of messages and recipient of statuses, digits only. */
  user?: string | undefined;
  /** The default sender's profile name. */
  profileName?: string | undefined;
  /** The clock for timestamps. Statuses of one message are spaced one second apart from it. */
  now?: (() => Date) | undefined;
  /**
   * Write every non-ASCII character as a lowercase `\uXXXX` escape before
   * signing, as Graph webhooks have historically been encoded. Default `true`.
   */
  escapeNonAscii?: boolean | undefined;
  /** Allow HTTP delivery to a host that is not loopback. Default `false`. */
  allowRemote?: boolean | undefined;
}

/**
 * When something happened: a `Date`, Unix seconds as a number, or Unix seconds
 * as the string Meta puts in items.
 *
 * @inline
 */
type TimeInput = Date | number | string;

/**
 * Fields every message builder accepts.
 *
 * @inline
 */
interface BaseMessageInput {
  /** The message id. Default: the next `wamid.` id of this simulator. */
  id?: string | undefined;
  /**
   * The sender, digits only, or `null` for a sender whose phone number Meta
   * leaves out (a user with a username), named by `from_user_id` and the
   * contact's `user_id` alone. Default: the simulator's `user`.
   */
  from?: string | null | undefined;
  /**
   * The sender's business-scoped user id, sent as `from_user_id` and as the
   * contact's `user_id`, or `null` for none: the phone-number-only shape Meta
   * sent before business-scoped user ids. Default: a sample id derived from the
   * sender's phone number (the simulator's `user` when `from` is `null`), so
   * each number has its own.
   */
  fromUserId?: string | null | undefined;
  /**
   * The sender's parent business-scoped user id, sent as `from_parent_user_id`
   * and as the contact's `parent_user_id`, as for a business with parent ids
   * enabled. Default: none.
   */
  parentUserId?: string | undefined;
  /** The sender's profile name. Default: the simulator's `profileName`. */
  profileName?: string | undefined;
  /** When the message was sent. Default: `now()`. */
  timestamp?: TimeInput | undefined;
  /** Id of the message this one replies to (`context.id`). */
  replyTo?: string | undefined;
  /** A Click to WhatsApp ad referral: `true` for a sample one, or the fields to set. */
  referral?: true | Partial<Referral> | undefined;
  /** Mark the message as forwarded (`context.forwarded`). */
  forwarded?: boolean | undefined;
}

/**
 * Fields of a message builder that lists the sender in `contacts`: every one
 * but `message.system`.
 *
 * @inline
 */
interface MessageInput extends BaseMessageInput {
  /** The sender's username, sent as the contact's `profile.username`. Default: none. */
  username?: string | undefined;
}

/**
 * Fields of a media message builder.
 *
 * @inline
 */
interface MediaInput extends MessageInput {
  /** The media id. Default: a sample id. */
  mediaId?: string | undefined;
  /** The file's MIME type. Default: a type Meta accepts for the kind. */
  mimeType?: string | undefined;
}

/**
 * An error to put on a failed status, an unsupported message or `value.errors`.
 * `title` and `message` default to Meta's text for known codes.
 *
 * @inline
 */
interface ErrorInput {
  /** Meta's error code. Default: a code that fits the event. */
  code?: number | undefined;
  /** Meta's short description. */
  title?: string | undefined;
  /** Meta's message. */
  message?: string | undefined;
  /** `error_data.details`. */
  details?: string | undefined;
}

/**
 * Fields every status builder accepts. `sent`, `delivered` and `read` list the
 * recipient in `contacts` with the simulator's `profileName`, as Meta does;
 * the other statuses carry no contacts.
 *
 * @inline
 */
interface StatusInput {
  /** Id of the outbound message. Default: the next `wamid.` id of this simulator. */
  messageId?: string | undefined;
  /**
   * The recipient, digits only, or `null` for a recipient whose phone number
   * Meta leaves out (a message sent to a business-scoped user id), named by
   * `recipient_user_id` alone. Default: the simulator's `user`.
   */
  recipientId?: string | null | undefined;
  /**
   * The recipient's business-scoped user id, sent as `recipient_user_id` and
   * as the contact's `user_id`, or `null` for none: the phone-number-only
   * shape Meta sent before business-scoped user ids. Default: a sample id
   * derived from the recipient's phone number (the simulator's `user` when
   * `recipientId` is `null`), except on a `failed` status of a message sent to
   * a phone number, which Meta sends without one.
   */
  recipientUserId?: string | null | undefined;
  /**
   * The recipient's parent business-scoped user id, sent as
   * `recipient_parent_user_id` and as the contact's `parent_user_id`, as for a
   * business with parent ids enabled. Default: none.
   */
  parentUserId?: string | undefined;
  /** `biz_opaque_callback_data`. Absent by default. */
  callbackData?: string | undefined;
  /** Pricing to report, or `null` for none. Default: service pricing on `sent` and `delivered`. */
  pricing?: Pricing | null | undefined;
  /** A conversation object. Absent by default, as from Graph API v24.0. */
  conversation?: Conversation | undefined;
  /** When the status changed. Default: `now()`. */
  timestamp?: TimeInput | undefined;
}

/**
 * Fields of a `delivered` or `read` status builder.
 *
 * @inline
 */
interface SeenStatusInput extends StatusInput {
  /**
   * The recipient's username, sent as the contact's `profile.username`. Meta
   * leaves it out of `sent` statuses. Default: none.
   */
  username?: string | undefined;
}

/**
 * Fields every builder of a non-`messages` field accepts.
 *
 * @inline
 */
interface FieldInput {
  /** `entry.time`. Default: `now()`. */
  time?: TimeInput | undefined;
}

/**
 * Fields of a template update builder.
 *
 * @inline
 */
interface TemplateInput extends FieldInput {
  /** The template id. Default: the fake Graph API's first template id. */
  templateId?: string | number | undefined;
  /** The template's name. */
  templateName?: string | undefined;
  /** The template's language and locale code. */
  language?: string | undefined;
}

/**
 * The input of {@link WebhookSimulator.build} for each event name. Every field
 * is optional and overrides a realistic default, and every field an event adds
 * can be set.
 */
export interface BuildInput {
  /** A text message. */
  'message.text': MessageInput & {
    /** The text. */
    body?: string | undefined;
  };
  /** An image message. */
  'message.image': MediaInput & {
    /** The caption. */
    caption?: string | undefined;
  };
  /** A video message. */
  'message.video': MediaInput & {
    /** The caption. */
    caption?: string | undefined;
  };
  /** An audio message or voice note. */
  'message.audio': MediaInput & {
    /** `true` for a voice note. */
    voice?: boolean | undefined;
  };
  /** A document message. */
  'message.document': MediaInput & {
    /** The caption. */
    caption?: string | undefined;
    /** The file name. */
    filename?: string | undefined;
  };
  /** A sticker message. */
  'message.sticker': MediaInput & {
    /** `true` for an animated sticker. */
    animated?: boolean | undefined;
  };
  /** A reaction. */
  'message.reaction': MessageInput & {
    /** Id of the message reacted to. */
    targetMessageId?: string | undefined;
    /** The emoji, or `null` for a removed reaction. */
    emoji?: string | null | undefined;
  };
  /** A shared location. */
  'message.location': MessageInput & {
    /** Latitude in degrees. */
    latitude?: number | undefined;
    /** Longitude in degrees. */
    longitude?: number | undefined;
    /** The place's name. */
    name?: string | undefined;
    /** The place's address. */
    address?: string | undefined;
  };
  /** Shared contact cards. */
  'message.contacts': MessageInput & {
    /** The cards, in Meta's wire format. */
    contacts?: ReadonlyArray<Readonly<Record<string, unknown>>> | undefined;
  };
  /** A tap on a template's quick-reply button. */
  'message.button': MessageInput & {
    /** The button's payload. */
    payload?: string | undefined;
    /** The button's label. */
    text?: string | undefined;
  };
  /** A tap on a reply button. */
  'message.button_reply': MessageInput & {
    /** The button id. */
    buttonId?: string | undefined;
    /** The button's label. */
    title?: string | undefined;
  };
  /** A chosen list row. */
  'message.list_reply': MessageInput & {
    /** The row id. */
    rowId?: string | undefined;
    /** The row's title. */
    title?: string | undefined;
    /** The row's description. */
    description?: string | undefined;
  };
  /** A completed flow. */
  'message.flow_reply': MessageInput & {
    /** The flow token. */
    flowToken?: string | undefined;
    /** The answers, written into `response_json` next to `flow_token`. */
    response?: Readonly<Record<string, unknown>> | undefined;
  };
  /** A cart sent from a catalog. */
  'message.order': MessageInput & {
    /** The `order` object, in Meta's wire format. */
    order?: Readonly<Record<string, unknown>> | undefined;
  };
  /**
   * A system message: by default, the sender changed their phone number. It
   * lists no contacts.
   */
  'message.system': BaseMessageInput & {
    /**
     * The identity change to report. `user_changed_number` (default) moves the
     * sender to a new phone number, sent as `wa_id`. `user_changed_user_id`
     * reports only the new business-scoped user id, as Meta does when it
     * cannot share the new number; it has a `wa_id` only when `from` is a phone
     * number. Both give the sender a new sample `user_id` with the old one in
     * `previous_user_id` (none when `fromUserId` is `null`), and a new
     * `parent_user_id` with the old one in `previous_parent_user_id` when
     * `parentUserId` is given.
     */
    systemType?: 'user_changed_number' | 'user_changed_user_id' | undefined;
    /** The `system` object, in Meta's wire format, sent as given instead of `systemType`'s. */
    system?: Readonly<Record<string, unknown>> | undefined;
  };
  /** An edit of an earlier message. */
  'message.edit': MessageInput & {
    /** Id of the edited message. */
    originalMessageId?: string | undefined;
    /** The edited message, in Meta's wire format. */
    message?: Readonly<Record<string, unknown>> | undefined;
  };
  /** A deletion of an earlier message. */
  'message.revoke': MessageInput & {
    /** Id of the deleted message. */
    originalMessageId?: string | undefined;
  };
  /** A message type the Cloud API cannot deliver. */
  'message.unsupported': MessageInput &
    ErrorInput & {
      /** The type the user sent. */
      unsupportedType?: string | undefined;
    };
  /** A message of a type Myna does not model. */
  'message.unknown': MessageInput & {
    /** The message `type`. */
    type?: string | undefined;
    /** Fields to add to the message. */
    fields?: Readonly<Record<string, unknown>> | undefined;
  };
  /** A `sent` status. */
  'status.sent': StatusInput;
  /** A `delivered` status. */
  'status.delivered': SeenStatusInput;
  /** A `read` status. */
  'status.read': SeenStatusInput;
  /** A `played` status. */
  'status.played': StatusInput;
  /** A `failed` status, with one error. */
  'status.failed': StatusInput & ErrorInput;
  /** A `deleted` status. */
  'status.deleted': StatusInput;
  /** A status Myna does not model. */
  'status.unknown': StatusInput & {
    /** The status value. */
    status?: string | undefined;
  };
  /** An error in `value.errors`. */
  'platform.error': ErrorInput;
  /** A template status change. */
  'template.status': TemplateInput & {
    /** The new status. */
    event?: string | undefined;
    /** Meta's reason. */
    reason?: string | undefined;
  };
  /** A template quality change. */
  'template.quality': TemplateInput & {
    /** The score before. */
    previousScore?: string | undefined;
    /** The new score. */
    newScore?: string | undefined;
  };
  /** A template category notice or change. */
  'template.category': TemplateInput & {
    /** The category now, or after the change. */
    newCategory?: string | undefined;
    /** The category before a completed change. */
    previousCategory?: string | undefined;
    /** The category Meta will move the template to. */
    correctCategory?: string | undefined;
    /** When Meta will make the change. */
    effectiveAt?: TimeInput | undefined;
  };
  /** An account update. */
  'account.update': FieldInput & {
    /** What happened. */
    event?: string | undefined;
  };
  /** A phone number quality or limit change. */
  'phone_number.quality': FieldInput & {
    /** What happened. */
    event?: string | undefined;
    /**
     * The daily messaging limit, sent as `max_daily_conversations_per_business`
     * (which replaced `current_limit`), e.g. `TIER_10K`. Default `TIER_UNLIMITED`.
     */
    dailyConversationLimit?: string | undefined;
  };
  /** A display name decision. */
  'phone_number.name': FieldInput & {
    /** The decision. */
    decision?: string | undefined;
    /** The requested display name. */
    requestedName?: string | undefined;
    /** Why a name was rejected. */
    rejectionReason?: string | undefined;
  };
  /** A business username status change. */
  'phone_number.username': FieldInput & {
    /** The username. Default `myna.test`. Left out when `status` is `deleted`, as Meta does. */
    username?: string | undefined;
    /** `approved` (default), `reserved` or `deleted`. */
    status?: string | undefined;
    /** Why, e.g. `revoked` when Meta revoked the username. Default: none. */
    context?: string | undefined;
  };
  /** A change of a field Myna does not type. */
  'change.unknown': FieldInput & {
    /** The field. */
    field?: string | undefined;
    /** The change's value. */
    value?: unknown;
  };
  /** A marketing preference change. */
  'user.preference': {
    /**
     * The user, digits only, or `null` for a user whose phone number Meta
     * leaves out, named by `user_id` alone. Default: the simulator's `user`.
     */
    waId?: string | null | undefined;
    /**
     * The user's business-scoped user id, sent as `user_id` on the item and the
     * contact, or `null` for none: the phone-number-only shape Meta sent before
     * business-scoped user ids. Default: a sample id derived from the user's
     * phone number (the simulator's `user` when `waId` is `null`).
     */
    userId?: string | null | undefined;
    /**
     * The user's parent business-scoped user id, sent as `parent_user_id` on
     * the item and the contact. Default: none.
     */
    parentUserId?: string | undefined;
    /** The user's username, sent as the contact's `profile.username`. Default: none. */
    username?: string | undefined;
    /** What the preference is about. Default `marketing_messages`. */
    category?: string | undefined;
    /** `stop` (default) or `resume`. */
    preference?: string | undefined;
    /** When the user changed it. Default: `now()`. */
    timestamp?: TimeInput | undefined;
  };
}

/** Where a payload goes: a router in this process, or a URL to POST to. */
export type DeliveryTarget = WebhookRouter | string | URL;

/** How one delivery is signed and sent. */
export interface DeliveryOptions {
  /** Send this `X-Hub-Signature-256` value instead of the computed one, or `null` to send none. */
  signature?: string | null | undefined;
  /** Sign with this secret instead of the simulator's. */
  appSecret?: string | undefined;
  /** Extra request headers. */
  headers?: Readonly<Record<string, string>> | undefined;
}

/** The answer to one delivery. */
export interface DeliveryResult {
  /** The HTTP status. */
  readonly status: number;
  /** The response body. */
  readonly body: string;
  /** The payload that was delivered. */
  readonly payload: WebhookPayload;
}

/**
 * One status the loop emits for a message. A failed status names the error it
 * carries; its `title` defaults to Meta's text for the code.
 */
export type StatusStep =
  | 'sent'
  | 'delivered'
  | 'read'
  | 'played'
  | 'deleted'
  | {
      /** `failed`. */
      readonly status: 'failed';
      /** Meta's error code, e.g. `131026`. */
      readonly code: number;
      /** The error's title. */
      readonly title?: string | undefined;
      /** `error_data.details`. */
      readonly details?: string | undefined;
    };

/** The statuses the loop emits for one message, in order. */
export type StatusPlan = ReadonlyArray<StatusStep>;

/** Options of {@link WebhookSimulator.loop}. */
export interface StatusLoopOptions {
  /** The statuses per message, or a function choosing them per send. Default `sent`, `delivered`, `read`. */
  plan?: StatusPlan | ((message: AcceptedMessage) => StatusPlan) | undefined;
  /** `reverse` delivers each plan back to front, to exercise out-of-order handling. Default `forward`. */
  order?: 'forward' | 'reverse' | undefined;
  /** Put all statuses of one flush in a single payload. Default `false`. */
  batch?: boolean | undefined;
}

/** A running status loop. */
export interface StatusLoop {
  /** Deliver the statuses of every send accepted since the last flush. */
  flush(): Promise<DeliveryResult[]>;
  /** Flush every `intervalMs` until {@link StatusLoop.stop}. */
  start(intervalMs?: number): void;
  /** Stop flushing and wait for a flush in progress. */
  stop(): Promise<void>;
}

/** A webhook recorded from real traffic, scrubbed of private values. */
export interface RecordedWebhook {
  /** About the recording. */
  readonly meta: {
    /** The day it was recorded, `YYYY-MM-DD`. */
    readonly recordedOn: string;
    /** When it arrived, as an ISO 8601 timestamp; replay uses the gaps. */
    readonly receivedAt?: string | undefined;
    /** The Graph API version of the app that received it, e.g. `v25.0`. */
    readonly graphVersion?: string | undefined;
    /** The event names the body splits into, in order. */
    readonly events?: ReadonlyArray<WebhookEventName> | undefined;
    /** Whether the original bytes had non-ASCII characters escaped as `\uXXXX`. */
    readonly nonAsciiEscaped?: boolean | undefined;
  };
  /** The body as received, after scrubbing. */
  readonly body: WebhookPayload;
}

/** Options of {@link WebhookSimulator.replay}. */
export interface ReplayOptions {
  /** `none` (default) delivers back to back; `recorded` keeps the gaps between `receivedAt` times. */
  timing?: 'none' | 'recorded' | undefined;
  /** Divide recorded gaps by this. Default 1. */
  speed?: number | undefined;
  /** Longest wait between two deliveries, in milliseconds. Default 5 000. */
  maxDelayMs?: number | undefined;
}
